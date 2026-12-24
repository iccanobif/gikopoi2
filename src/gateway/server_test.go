package gateway

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

const (
	testTokenSecret = "test-token-secret"
	testAdminSecret = "test-admin-secret"
	testStreamKey   = "for:bar:0:1"
)

// ---------------------------------------------------------------------------
// Test harness

type eventRecorder struct {
	mu     sync.Mutex
	events []Event
}

func (e *eventRecorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Header.Get("Authorization") != "Bearer "+testAdminSecret {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	var event Event
	if err := json.NewDecoder(r.Body).Decode(&event); err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	e.mu.Lock()
	e.events = append(e.events, event)
	e.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (e *eventRecorder) count(eventType string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	n := 0
	for _, event := range e.events {
		if event.Type == eventType {
			n++
		}
	}
	return n
}

type testEnv struct {
	t       *testing.T
	gateway *Server
	http    *httptest.Server
	events  *eventRecorder
}

func freeUDPPort(t *testing.T) int {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	return conn.LocalAddr().(*net.UDPAddr).Port
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	events := &eventRecorder{}
	webhook := httptest.NewServer(events)
	t.Cleanup(webhook.Close)

	logLevel := slog.LevelWarn
	if testing.Verbose() {
		logLevel = slog.LevelInfo
	}
	gateway, err := New(Config{
		UDPPort:                 freeUDPPort(t),
		TokenSecret:             testTokenSecret,
		AdminSecret:             testAdminSecret,
		WebhookURL:              webhook.URL,
		PublisherConnectTimeout: 5 * time.Second,
		WatcherConnectTimeout:   5 * time.Second,
		ICEDisconnectedTimeout:  time.Second,
		ICEFailedTimeout:        2 * time.Second,
		ICEKeepaliveInterval:    200 * time.Millisecond,
		Logger:                  slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: logLevel})),
	})
	if err != nil {
		t.Fatal(err)
	}
	httpServer := httptest.NewServer(gateway.Handler())
	t.Cleanup(func() {
		httpServer.Close()
		_ = gateway.Close()
	})
	return &testEnv{t: t, gateway: gateway, http: httpServer, events: events}
}

func (env *testEnv) token(userID, streamKey, role string) string {
	token, err := SignToken(testTokenSecret, userID, streamKey, role, 30*time.Second)
	if err != nil {
		env.t.Fatal(err)
	}
	return token
}

// postOffer sends an offer like the browser does: without waiting for ICE gathering,
// so the gateway has to learn the client's address from its connectivity checks.
func (env *testEnv) postOffer(path, token, offer string) (*http.Response, string) {
	req, _ := http.NewRequest(http.MethodPost, env.http.URL+path, strings.NewReader(offer))
	req.Header.Set("Content-Type", "application/sdp")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		env.t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	return resp, string(body)
}

func (env *testEnv) admin(method, path string) int {
	req, _ := http.NewRequest(method, env.http.URL+path, nil)
	req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		env.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

func (env *testEnv) streams() []StreamInfo {
	return env.gateway.listStreams().Streams
}

func watcherCount(streams []StreamInfo) int {
	n := 0
	for _, info := range streams {
		n += len(info.Watchers)
	}
	return n
}

func newClientAPI(t *testing.T) *webrtc.API {
	m := &webrtc.MediaEngine{}
	if err := m.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	registry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(m, registry); err != nil {
		t.Fatal(err)
	}
	se := webrtc.SettingEngine{}
	se.SetICETimeouts(time.Second, 2*time.Second, 200*time.Millisecond)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(registry), webrtc.WithSettingEngine(se))
}

func waitFor(t *testing.T, what string, timeout time.Duration, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

type clientState struct {
	mu    sync.Mutex
	state webrtc.PeerConnectionState
}

func (c *clientState) get() webrtc.PeerConnectionState {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state
}

func (c *clientState) isDown() bool {
	s := c.get()
	return s == webrtc.PeerConnectionStateFailed || s == webrtc.PeerConnectionStateClosed
}

func trackState(pc *webrtc.PeerConnection) *clientState {
	state := &clientState{}
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) {
		state.mu.Lock()
		state.state = s
		state.mu.Unlock()
	})
	return state
}

// testPublisher sends fake VP8 and Opus media.
type testPublisher struct {
	pc         *webrtc.PeerConnection
	state      *clientState
	sessionURL string
	pliCount   atomic.Int32
	stop       chan struct{}
	stopOnce   sync.Once
}

func (env *testEnv) publish(userID, streamKey string) *testPublisher {
	env.t.Helper()
	return env.publishWithToken(streamKey, env.token(userID, streamKey, rolePublish))
}

func (env *testEnv) publishWithToken(streamKey, token string) *testPublisher {
	t := env.t
	t.Helper()
	pc, err := newClientAPI(t).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	p := &testPublisher{pc: pc, state: trackState(pc), stop: make(chan struct{})}
	t.Cleanup(p.close)

	video, _ := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8}, "video", "pub")
	audio, _ := webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus}, "audio", "pub")
	videoSender, err := pc.AddTrack(video)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := pc.AddTrack(audio); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			packets, _, err := videoSender.ReadRTCP()
			if err != nil {
				return
			}
			for _, packet := range packets {
				if _, ok := packet.(*rtcp.PictureLossIndication); ok {
					p.pliCount.Add(1)
				}
			}
		}
	}()

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	resp, body := env.postOffer("/publish/"+streamKey, token, offer.SDP)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("publish: status %d: %s", resp.StatusCode, body)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: body}); err != nil {
		t.Fatal(err)
	}
	p.sessionURL = env.resolveLocation(resp, "/publish/"+streamKey)

	go func() {
		videoTicker := time.NewTicker(33 * time.Millisecond)
		audioTicker := time.NewTicker(20 * time.Millisecond)
		defer videoTicker.Stop()
		defer audioTicker.Stop()
		frame := make([]byte, 1500)
		for {
			select {
			case <-p.stop:
				return
			case <-videoTicker.C:
				_ = video.WriteSample(media.Sample{Data: frame, Duration: 33 * time.Millisecond})
			case <-audioTicker.C:
				_ = audio.WriteSample(media.Sample{Data: []byte{0xf8, 0xff, 0xfe}, Duration: 20 * time.Millisecond})
			}
		}
	}()
	return p
}

func (p *testPublisher) close() {
	p.stopOnce.Do(func() {
		close(p.stop)
		_ = p.pc.Close()
	})
}

func (env *testEnv) resolveLocation(resp *http.Response, requestPath string) string {
	location := resp.Header.Get("Location")
	if location == "" {
		env.t.Fatal("no Location header")
	}
	base, _ := url.Parse(env.http.URL + requestPath)
	ref, err := url.Parse(location)
	if err != nil {
		env.t.Fatal(err)
	}
	return base.ResolveReference(ref).String()
}

// testWatcher counts the RTP packets it receives.
type testWatcher struct {
	pc         *webrtc.PeerConnection
	state      *clientState
	sessionURL string
	video      atomic.Int64
	audio      atomic.Int64
}

func (env *testEnv) newWatcherOffer() (*webrtc.PeerConnection, string) {
	t := env.t
	pc, err := newClientAPI(t).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	for _, kind := range []webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo} {
		if _, err := pc.AddTransceiverFromKind(kind, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
			t.Fatal(err)
		}
	}
	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	return pc, offer.SDP
}

func (env *testEnv) watch(userID, streamKey string) *testWatcher {
	t := env.t
	t.Helper()
	pc, offer := env.newWatcherOffer()
	w := &testWatcher{pc: pc, state: trackState(pc)}
	pc.OnTrack(func(track *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		counter := &w.audio
		if track.Kind() == webrtc.RTPCodecTypeVideo {
			counter = &w.video
		}
		for {
			if _, _, err := track.ReadRTP(); err != nil {
				return
			}
			counter.Add(1)
		}
	})
	resp, body := env.postOffer("/watch/"+streamKey, env.token(userID, streamKey, roleWatch), offer)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("watch: status %d: %s", resp.StatusCode, body)
	}
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: body}); err != nil {
		t.Fatal(err)
	}
	w.sessionURL = env.resolveLocation(resp, "/watch/"+streamKey)
	return w
}

// waitReceiving waits until the watcher has received at least n more video and audio
// packets than it had when called.
func (w *testWatcher) waitReceiving(t *testing.T, n int64) {
	t.Helper()
	video, audio := w.video.Load(), w.audio.Load()
	waitFor(t, "watcher to receive media", 10*time.Second, func() bool {
		return w.video.Load() >= video+n && w.audio.Load() >= audio+n
	})
}

func (w *testWatcher) isReceiving() bool {
	before := w.video.Load()
	time.Sleep(500 * time.Millisecond)
	return w.video.Load() > before
}

func (env *testEnv) waitPublisherConnected(n int) {
	waitFor(env.t, "publisher-connected event", 10*time.Second, func() bool {
		return env.events.count(EventPublisherConnected) >= n
	})
}

func deleteSession(t *testing.T, sessionURL string) int {
	req, _ := http.NewRequest(http.MethodDelete, sessionURL, nil)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

// ---------------------------------------------------------------------------
// Tests

func TestWatchersReceiveMedia(t *testing.T) {
	env := newTestEnv(t)
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)

	watcher1 := env.watch("watcher1", testStreamKey)
	watcher2 := env.watch("watcher2", testStreamKey)
	watcher1.waitReceiving(t, 20)
	watcher2.waitReceiving(t, 20)

	streams := env.streams()
	if len(streams) != 1 || watcherCount(streams) != 2 {
		t.Fatalf("unexpected streams: %+v", streams)
	}

	// The bitrates are measured once a second.
	deadline := time.Now().Add(5 * time.Second)
	for {
		tracks := env.streams()[0].Tracks
		measured := len(tracks) == 2
		for _, track := range tracks {
			measured = measured && track.Bitrate > 0
		}
		if measured {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no bitrate measured for both tracks: %+v", tracks)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

func TestNewWatcherTriggersPLI(t *testing.T) {
	env := newTestEnv(t)
	publisher := env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)

	// Nobody asks for keyframes before there are watchers.
	time.Sleep(500 * time.Millisecond)
	if n := publisher.pliCount.Load(); n != 0 {
		t.Fatalf("got %d PLIs before any watcher joined", n)
	}

	watcher1 := env.watch("watcher1", testStreamKey)
	waitFor(t, "PLI after first watcher", 5*time.Second, func() bool { return publisher.pliCount.Load() >= 1 })
	watcher1.waitReceiving(t, 5)

	before := publisher.pliCount.Load()
	env.watch("watcher2", testStreamKey)
	waitFor(t, "PLI after second watcher", 5*time.Second, func() bool { return publisher.pliCount.Load() > before })
}

func TestKickWatcher(t *testing.T) {
	env := newTestEnv(t)
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)
	watcher1 := env.watch("watcher1", testStreamKey)
	watcher2 := env.watch("watcher2", testStreamKey)
	watcher1.waitReceiving(t, 10)
	watcher2.waitReceiving(t, 10)

	if status := env.admin(http.MethodDelete, "/admin/streams/"+testStreamKey+"/watchers/watcher2"); status != http.StatusNoContent {
		t.Fatalf("kick: status %d", status)
	}

	waitFor(t, "kicked watcher's connection to go down", 10*time.Second, watcher2.state.isDown)
	if watcher2.isReceiving() {
		t.Fatal("kicked watcher still receives media")
	}
	watcher1.waitReceiving(t, 10)
	if watcher1.state.isDown() {
		t.Fatal("the other watcher was disconnected")
	}
	if streams := env.streams(); watcherCount(streams) != 1 || streams[0].Watchers[0].UserID != "watcher1" {
		t.Fatalf("unexpected streams: %+v", streams)
	}
}

func TestKickRevokesWatchTokens(t *testing.T) {
	env := newTestEnv(t)
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)

	oldToken := env.token("watcher", testStreamKey, roleWatch)
	otherUserToken := env.token("other", testStreamKey, roleWatch)
	_, offer := env.newWatcherOffer()
	if resp, body := env.postOffer("/watch/"+testStreamKey, oldToken, offer); resp.StatusCode != http.StatusCreated {
		t.Fatalf("watch: status %d: %s", resp.StatusCode, body)
	}

	time.Sleep(2 * time.Millisecond)
	kickPath := fmt.Sprintf("/admin/streams/%s/watchers/watcher?issuedBefore=%d", testStreamKey, time.Now().UnixMilli())
	if status := env.admin(http.MethodDelete, kickPath); status != http.StatusNoContent {
		t.Fatalf("kick: status %d", status)
	}

	// The kicked user can't come back with a token it got before the kick...
	_, offer = env.newWatcherOffer()
	if resp, body := env.postOffer("/watch/"+testStreamKey, oldToken, offer); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("watch with a revoked token: status %d, want 403: %s", resp.StatusCode, body)
	}
	// ...but can with a token issued after it.
	time.Sleep(2 * time.Millisecond)
	env.watch("watcher", testStreamKey).waitReceiving(t, 10)
	// Other users' tokens aren't affected.
	_, offer = env.newWatcherOffer()
	if resp, body := env.postOffer("/watch/"+testStreamKey, otherUserToken, offer); resp.StatusCode != http.StatusCreated {
		t.Fatalf("watch with another user's token: status %d: %s", resp.StatusCode, body)
	}

	if status := env.admin(http.MethodDelete, "/admin/streams/"+testStreamKey+"/watchers/watcher?issuedBefore=abc"); status != http.StatusBadRequest {
		t.Fatalf("kick with invalid issuedBefore: status %d, want 400", status)
	}
}

func TestWatchTokenRevocationsArePruned(t *testing.T) {
	env := newTestEnv(t)
	env.gateway.mu.Lock()
	env.gateway.revokedWatchTokens["old"] = watchTokenRevocation{recordedAt: time.Now().Add(-watchTokenRevocationRetention - time.Second)}
	env.gateway.revokedWatchTokens["new"] = watchTokenRevocation{recordedAt: time.Now()}
	env.gateway.pruneWatchTokenRevocationsLocked(time.Now())
	_, hasOld := env.gateway.revokedWatchTokens["old"]
	_, hasNew := env.gateway.revokedWatchTokens["new"]
	env.gateway.mu.Unlock()
	if hasOld || !hasNew {
		t.Fatalf("hasOld: %v, hasNew: %v", hasOld, hasNew)
	}
}

func TestEndStream(t *testing.T) {
	env := newTestEnv(t)
	publisher := env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)
	watcher1 := env.watch("watcher1", testStreamKey)
	watcher2 := env.watch("watcher2", testStreamKey)
	watcher1.waitReceiving(t, 10)
	watcher2.waitReceiving(t, 10)

	// A stream on another key must not be affected.
	otherPublisher := env.publish("other", "for:bar:1:1")
	env.waitPublisherConnected(2)

	if status := env.admin(http.MethodDelete, "/admin/streams/"+testStreamKey); status != http.StatusNoContent {
		t.Fatalf("end stream: status %d", status)
	}
	waitFor(t, "publisher and watchers to go down", 10*time.Second, func() bool {
		return publisher.state.isDown() && watcher1.state.isDown() && watcher2.state.isDown()
	})
	if otherPublisher.state.isDown() {
		t.Fatal("publisher of another stream was disconnected")
	}

	// Ended by the backend: no publisher-disconnected event.
	time.Sleep(500 * time.Millisecond)
	if n := env.events.count(EventPublisherDisconnected); n != 0 {
		t.Fatalf("got %d publisher-disconnected events", n)
	}
	if streams := env.streams(); len(streams) != 1 {
		t.Fatalf("unexpected streams: %+v", streams)
	}

	_, offer := env.newWatcherOffer()
	resp, _ := env.postOffer("/watch/"+testStreamKey, env.token("watcher3", testStreamKey, roleWatch), offer)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("watching an ended stream: status %d, want 409", resp.StatusCode)
	}
}

func TestPublisherDeleteEndsStream(t *testing.T) {
	env := newTestEnv(t)
	publisher := env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)
	watcher := env.watch("watcher1", testStreamKey)
	watcher.waitReceiving(t, 10)

	if status := deleteSession(t, publisher.sessionURL); status != http.StatusNoContent {
		t.Fatalf("delete: status %d", status)
	}
	waitFor(t, "watcher to go down", 10*time.Second, watcher.state.isDown)
	if streams := env.streams(); len(streams) != 0 {
		t.Fatalf("unexpected streams: %+v", streams)
	}
	if n := env.events.count(EventPublisherDisconnected); n != 0 {
		t.Fatalf("got %d publisher-disconnected events", n)
	}
}

func TestWatcherDelete(t *testing.T) {
	env := newTestEnv(t)
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)
	watcher := env.watch("watcher1", testStreamKey)
	watcher.waitReceiving(t, 10)

	if status := deleteSession(t, watcher.sessionURL); status != http.StatusNoContent {
		t.Fatalf("delete: status %d", status)
	}
	if streams := env.streams(); len(streams) != 1 || watcherCount(streams) != 0 {
		t.Fatalf("unexpected streams: %+v", streams)
	}
	if status := deleteSession(t, watcher.sessionURL); status != http.StatusNoContent {
		t.Fatalf("second delete: status %d, want 204", status)
	}
}

func TestPublisherCrashSendsEvent(t *testing.T) {
	env := newTestEnv(t)
	publisher := env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)

	// Close the connection without DELETE, like a crashed browser.
	publisher.close()
	waitFor(t, "publisher-disconnected event", 10*time.Second, func() bool {
		return env.events.count(EventPublisherDisconnected) == 1
	})
}

func TestPublisherReconnectKeepsWatchers(t *testing.T) {
	env := newTestEnv(t)
	publisher1 := env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(1)
	watcher := env.watch("watcher1", testStreamKey)
	watcher.waitReceiving(t, 10)

	// A second publish for the same stream replaces the first publisher session.
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(2)
	waitFor(t, "old publisher to go down", 10*time.Second, publisher1.state.isDown)

	watcher.waitReceiving(t, 20)
	if watcher.state.isDown() {
		t.Fatal("watcher was disconnected")
	}
	if n := env.events.count(EventPublisherDisconnected); n != 0 {
		t.Fatalf("got %d publisher-disconnected events for a replaced publisher", n)
	}
}

func TestWatchWithoutPublisher(t *testing.T) {
	env := newTestEnv(t)
	_, offer := env.newWatcherOffer()
	resp, _ := env.postOffer("/watch/"+testStreamKey, env.token("watcher", testStreamKey, roleWatch), offer)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("status %d, want 409", resp.StatusCode)
	}
}

func TestTokenRejection(t *testing.T) {
	env := newTestEnv(t)

	expired, _ := SignToken(testTokenSecret, "user", testStreamKey, rolePublish, -time.Minute)
	wrongSecret, _ := SignToken("another-secret", "user", testStreamKey, rolePublish, time.Minute)
	noSubject, _ := SignToken(testTokenSecret, "", testStreamKey, rolePublish, time.Minute)
	noExpiry, _ := jwt.NewWithClaims(jwt.SigningMethodHS256, TokenClaims{Stream: testStreamKey, Role: rolePublish,
		RegisteredClaims: jwt.RegisteredClaims{Subject: "user"}}).SignedString([]byte(testTokenSecret))
	unsigned, _ := jwt.NewWithClaims(jwt.SigningMethodNone, TokenClaims{Stream: testStreamKey, Role: rolePublish,
		RegisteredClaims: jwt.RegisteredClaims{Subject: "user", ExpiresAt: jwt.NewNumericDate(time.Now().Add(time.Minute))}}).
		SignedString(jwt.UnsafeAllowNoneSignatureType)

	cases := []struct {
		name  string
		path  string
		token string
		want  int
	}{
		{"missing token", "/publish/" + testStreamKey, "", http.StatusUnauthorized},
		{"garbage", "/publish/" + testStreamKey, "not-a-jwt", http.StatusUnauthorized},
		{"expired", "/publish/" + testStreamKey, expired, http.StatusUnauthorized},
		{"wrong secret", "/publish/" + testStreamKey, wrongSecret, http.StatusUnauthorized},
		{"no subject", "/publish/" + testStreamKey, noSubject, http.StatusUnauthorized},
		{"no expiry", "/publish/" + testStreamKey, noExpiry, http.StatusUnauthorized},
		{"alg none", "/publish/" + testStreamKey, unsigned, http.StatusUnauthorized},
		{"other stream", "/publish/for:bar:0:2", env.token("user", testStreamKey, rolePublish), http.StatusForbidden},
		{"watch token used to publish", "/publish/" + testStreamKey, env.token("user", testStreamKey, roleWatch), http.StatusForbidden},
		{"publish token used to watch", "/watch/" + testStreamKey, env.token("user", testStreamKey, rolePublish), http.StatusForbidden},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			resp, body := env.postOffer(c.path, c.token, "v=0\r\n")
			if resp.StatusCode != c.want {
				t.Fatalf("status %d, want %d: %s", resp.StatusCode, c.want, body)
			}
		})
	}

	t.Run("admin API", func(t *testing.T) {
		for _, auth := range []string{"", "Bearer wrong", "Bearer " + testTokenSecret} {
			req, _ := http.NewRequest(http.MethodGet, env.http.URL+"/admin/streams", nil)
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("auth %q: status %d, want 401", auth, resp.StatusCode)
			}
		}
		if status := env.admin(http.MethodGet, "/admin/streams"); status != http.StatusOK {
			t.Fatalf("valid admin secret: status %d", status)
		}
	})
}

func (env *testEnv) adminWithBody(method, path, body, secret string) int {
	req, _ := http.NewRequest(method, env.http.URL+path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		env.t.Fatal(err)
	}
	resp.Body.Close()
	return resp.StatusCode
}

// listStreams calls GET /admin/streams through HTTP, like the backend does.
func (env *testEnv) listStreams() StreamList {
	req, _ := http.NewRequest(http.MethodGet, env.http.URL+"/admin/streams", nil)
	req.Header.Set("Authorization", "Bearer "+testAdminSecret)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		env.t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		env.t.Fatalf("list streams: status %d", resp.StatusCode)
	}
	var list StreamList
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		env.t.Fatal(err)
	}
	return list
}

func (env *testEnv) streamInfo(key string) *StreamInfo {
	for _, info := range env.listStreams().Streams {
		if info.StreamKey == key {
			return &info
		}
	}
	return nil
}

func sameJSON(t *testing.T, got json.RawMessage, want string) bool {
	t.Helper()
	var a, b any
	if err := json.Unmarshal(got, &a); err != nil {
		t.Fatalf("invalid JSON %q: %v", got, err)
	}
	if err := json.Unmarshal([]byte(want), &b); err != nil {
		t.Fatal(err)
	}
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return string(ja) == string(jb)
}

func TestListStreamsAndMetadata(t *testing.T) {
	env := newTestEnv(t)

	if list := env.listStreams(); len(list.Streams) != 0 || list.InstanceID != env.gateway.instanceID {
		t.Fatalf("unexpected empty list: %+v", list)
	}

	token, err := SignTokenWithMeta(testTokenSecret, "publisher", testStreamKey, rolePublish, 30*time.Second,
		json.RawMessage(`{"withVideo":true,"allowedListenerIDs":["a"]}`))
	if err != nil {
		t.Fatal(err)
	}
	publisher1 := env.publishWithToken(testStreamKey, token)

	// Before the publisher connects, the stream is listed but not ready.
	info := env.streamInfo(testStreamKey)
	if info == nil || info.Ready || info.Announced || info.Publisher == nil || info.Publisher.UserID != "publisher" {
		t.Fatalf("unexpected info before connection: %+v", info)
	}
	if !sameJSON(t, info.Metadata, `{"withVideo":true,"allowedListenerIDs":["a"]}`) {
		t.Fatalf("metadata from the token not stored: %s", info.Metadata)
	}

	env.waitPublisherConnected(1)
	watcher := env.watch("watcher1", testStreamKey)
	watcher.waitReceiving(t, 5)
	waitFor(t, "watcher to be listed as connected", 5*time.Second, func() bool {
		info := env.streamInfo(testStreamKey)
		return info != nil && len(info.Watchers) == 1 && info.Watchers[0].Connected
	})
	info = env.streamInfo(testStreamKey)
	if !info.Ready || !info.Announced || !info.Publisher.Connected || info.Watchers[0].UserID != "watcher1" {
		t.Fatalf("unexpected info after connection: %+v", info)
	}

	// PUT replaces the metadata.
	path := "/admin/streams/" + testStreamKey + "/metadata"
	if status := env.adminWithBody(http.MethodPut, path, `{"allowedListenerIDs":["a","b"]}`, testAdminSecret); status != http.StatusNoContent {
		t.Fatalf("put metadata: status %d", status)
	}
	if info := env.streamInfo(testStreamKey); !sameJSON(t, info.Metadata, `{"allowedListenerIDs":["a","b"]}`) {
		t.Fatalf("metadata not replaced: %s", info.Metadata)
	}
	if status := env.adminWithBody(http.MethodPut, path, `{not json`, testAdminSecret); status != http.StatusBadRequest {
		t.Fatalf("invalid metadata: status %d, want 400", status)
	}
	if status := env.adminWithBody(http.MethodPut, "/admin/streams/for:bar:5:5/metadata", `{}`, testAdminSecret); status != http.StatusNotFound {
		t.Fatalf("metadata of unknown stream: status %d, want 404", status)
	}
	if status := env.adminWithBody(http.MethodPut, path, `{}`, "wrong"); status != http.StatusUnauthorized {
		t.Fatalf("metadata with bad secret: status %d, want 401", status)
	}
	if status := env.adminWithBody(http.MethodGet, "/admin/streams", "", ""); status != http.StatusUnauthorized {
		t.Fatalf("list without secret: status %d, want 401", status)
	}

	// The publisher crashes: the stream stays listed, without publisher, still
	// announced, with its watcher waiting.
	publisher1.close()
	waitFor(t, "publisher to be gone", 10*time.Second, func() bool {
		info := env.streamInfo(testStreamKey)
		return info != nil && info.Publisher == nil
	})
	info = env.streamInfo(testStreamKey)
	if info.Ready || !info.Announced || len(info.Watchers) != 1 {
		t.Fatalf("unexpected info after publisher crash: %+v", info)
	}

	// A reconnecting publisher whose token has no metadata keeps the stored one...
	env.publish("publisher", testStreamKey)
	env.waitPublisherConnected(2)
	if info := env.streamInfo(testStreamKey); !info.Ready || !sameJSON(t, info.Metadata, `{"allowedListenerIDs":["a","b"]}`) {
		t.Fatalf("unexpected info after reconnection: %+v %s", info, info.Metadata)
	}
	// ...and one with metadata replaces it.
	token, _ = SignTokenWithMeta(testTokenSecret, "publisher", testStreamKey, rolePublish, 30*time.Second, json.RawMessage(`{"v":3}`))
	env.publishWithToken(testStreamKey, token)
	if info := env.streamInfo(testStreamKey); !sameJSON(t, info.Metadata, `{"v":3}`) {
		t.Fatalf("metadata not replaced by the new grant: %s", info.Metadata)
	}

	// Ended streams are not listed.
	env.admin(http.MethodDelete, "/admin/streams/"+testStreamKey)
	if list := env.listStreams(); len(list.Streams) != 0 {
		t.Fatalf("ended stream still listed: %+v", list)
	}
}

func TestListStreamsWithoutMetadata(t *testing.T) {
	env := newTestEnv(t)
	env.publish("publisher", testStreamKey)
	info := env.streamInfo(testStreamKey)
	if info == nil || string(info.Metadata) != "null" {
		t.Fatalf("expected null metadata: %+v", info)
	}
}

func TestCORS(t *testing.T) {
	env := newTestEnv(t)
	req, _ := http.NewRequest(http.MethodOptions, env.http.URL+"/publish/"+testStreamKey, nil)
	req.Header.Set("Origin", "https://gikopoipoi.net")
	req.Header.Set("Access-Control-Request-Method", "POST")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent ||
		resp.Header.Get("Access-Control-Allow-Origin") != "https://gikopoipoi.net" ||
		!strings.Contains(resp.Header.Get("Access-Control-Allow-Headers"), "Authorization") {
		t.Fatalf("bad preflight response: %d %v", resp.StatusCode, resp.Header)
	}
}
