// Package gateway is the gikopoi media gateway: a WebRTC relay with one publisher and
// any number of watchers per stream. Browsers negotiate with it directly through a
// WHIP/WHEP-like HTTP API, using short-lived tokens issued by the backend.
package gateway

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/rtcp"
	"github.com/pion/webrtc/v4"
)

// Config configures a Server. Zero durations get sensible defaults.
type Config struct {
	// UDPPort is the single UDP port all media goes through.
	UDPPort int
	// TCPPort, if not zero, enables ICE-TCP on that port, for networks that block UDP.
	TCPPort int
	// PublicIPs are the addresses advertised in the ICE candidates, if different from
	// the local ones (for example when running behind NAT or in Docker).
	PublicIPs []string

	TokenSecret string // shared with the backend, used to verify tokens
	AdminSecret string // used by the backend to call the admin API, and by the gateway to call the webhook
	WebhookURL  string // backend endpoint for publisher-connected and publisher-disconnected events

	// AllowedOrigins are the origins allowed by CORS. "*" allows any origin.
	AllowedOrigins []string

	PublisherConnectTimeout time.Duration // publisher sessions that don't connect in time are closed
	WatcherConnectTimeout   time.Duration // same for watchers
	OrphanStreamTimeout     time.Duration // a stream without a publisher for this long is ended
	ICEDisconnectedTimeout  time.Duration
	ICEFailedTimeout        time.Duration
	ICEKeepaliveInterval    time.Duration
	KeyframeMinInterval     time.Duration // minimum interval between PLIs sent to a publisher
	ReadyFallbackDelay      time.Duration // see maybePublisherReady

	Logger *slog.Logger
}

func (c *Config) setDefaults() {
	setDefault := func(d *time.Duration, value time.Duration) {
		if *d == 0 {
			*d = value
		}
	}
	setDefault(&c.PublisherConnectTimeout, 10*time.Second)
	setDefault(&c.WatcherConnectTimeout, 10*time.Second)
	setDefault(&c.OrphanStreamTimeout, 60*time.Second)
	setDefault(&c.ICEDisconnectedTimeout, 5*time.Second)
	setDefault(&c.ICEFailedTimeout, 10*time.Second)
	setDefault(&c.ICEKeepaliveInterval, 2*time.Second)
	setDefault(&c.KeyframeMinInterval, time.Second)
	setDefault(&c.ReadyFallbackDelay, 2*time.Second)
	if c.Logger == nil {
		c.Logger = slog.Default()
	}
	if len(c.AllowedOrigins) == 0 {
		c.AllowedOrigins = []string{"*"}
	}
}

// Event is the body of the webhook calls made to the backend.
type Event struct {
	Type      string `json:"type"` // publisher-connected or publisher-disconnected
	StreamKey string `json:"streamKey"`
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
}

const (
	EventPublisherConnected    = "publisher-connected"
	EventPublisherDisconnected = "publisher-disconnected"
)

// Server is the media gateway. Use Handler() to serve its HTTP API.
type Server struct {
	cfg        Config
	log        *slog.Logger
	instanceID string
	startedAt  time.Time

	settingEngine webrtc.SettingEngine
	udpMux        ice.UDPMux
	tcpMux        ice.TCPMux
	httpClient    *http.Client
	handler       http.Handler

	mu       sync.Mutex
	streams  map[string]*stream
	sessions map[string]*session
	closed   bool
	// revokedWatchTokens maps streamKey|userId to the latest kick of that user from
	// that stream, see isWatchTokenRevokedLocked.
	revokedWatchTokens map[string]watchTokenRevocation

	stop     chan struct{}
	stopOnce sync.Once
}

// New creates a Server and opens its media ports.
func New(cfg Config) (*Server, error) {
	cfg.setDefaults()
	if cfg.TokenSecret == "" || cfg.AdminSecret == "" {
		return nil, errors.New("TokenSecret and AdminSecret are required")
	}

	s := &Server{
		cfg:        cfg,
		log:        cfg.Logger,
		instanceID: randomID(),
		startedAt:  time.Now(),
		httpClient: &http.Client{Timeout: 5 * time.Second},
		streams:    map[string]*stream{},
		sessions:   map[string]*session{},
		stop:       make(chan struct{}),

		revokedWatchTokens: map[string]watchTokenRevocation{},
	}

	se := webrtc.SettingEngine{}
	// ICE-lite: the gateway has a known address, the browser does all the checks,
	// and no candidates need to be exchanged besides the one in the answer.
	se.SetLite(true)
	se.SetICETimeouts(cfg.ICEDisconnectedTimeout, cfg.ICEFailedTimeout, cfg.ICEKeepaliveInterval)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	if len(cfg.PublicIPs) > 0 {
		// Advertise the public IPs instead of the local (e.g. container) addresses
		// in the host candidates.
		err := se.SetICEAddressRewriteRules(webrtc.ICEAddressRewriteRule{
			External:        cfg.PublicIPs,
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteReplace,
		})
		if err != nil {
			return nil, fmt.Errorf("setting ICE address rewrite rules: %w", err)
		}
	}

	udpMux, err := ice.NewMultiUDPMuxFromPort(cfg.UDPPort, ice.UDPMuxFromPortWithNetworks(ice.NetworkTypeUDP4))
	if err != nil {
		return nil, fmt.Errorf("opening UDP port %d: %w", cfg.UDPPort, err)
	}
	s.udpMux = udpMux
	se.SetICEUDPMux(udpMux)
	networkTypes := []webrtc.NetworkType{webrtc.NetworkTypeUDP4}

	if cfg.TCPPort != 0 {
		listener, err := net.ListenTCP("tcp4", &net.TCPAddr{Port: cfg.TCPPort})
		if err != nil {
			_ = udpMux.Close()
			return nil, fmt.Errorf("opening TCP port %d: %w", cfg.TCPPort, err)
		}
		s.tcpMux = webrtc.NewICETCPMux(nil, listener, 8)
		se.SetICETCPMux(s.tcpMux)
		networkTypes = append(networkTypes, webrtc.NetworkTypeTCP4)
	}
	se.SetNetworkTypes(networkTypes)
	s.settingEngine = se

	mux := http.NewServeMux()
	mux.HandleFunc("POST /publish/{key}", s.handlePublish)
	mux.HandleFunc("POST /watch/{key}", s.handleWatch)
	mux.HandleFunc("DELETE /sessions/{id}", s.handleDeleteSession)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("DELETE /admin/streams/{key}", s.requireAdmin(s.handleEndStream))
	mux.HandleFunc("DELETE /admin/streams/{key}/watchers/{userId}", s.requireAdmin(s.handleKickWatcher))
	mux.HandleFunc("GET /admin/stats", s.requireAdmin(s.handleStats))
	mux.HandleFunc("GET /admin/streams", s.requireAdmin(s.handleListStreams))
	mux.HandleFunc("PUT /admin/streams/{key}/metadata", s.requireAdmin(s.handlePutMetadata))
	s.handler = s.cors(mux)

	go s.statsLoop()

	s.log.Info("media gateway started", "instanceId", s.instanceID, "udpPort", cfg.UDPPort,
		"tcpPort", cfg.TCPPort, "publicIPs", cfg.PublicIPs)
	return s, nil
}

// Handler returns the HTTP handler of the public and admin API.
func (s *Server) Handler() http.Handler { return s.handler }

// Close ends all streams and closes the media ports.
func (s *Server) Close() error {
	s.mu.Lock()
	s.closed = true
	keys := make([]string, 0, len(s.streams))
	for key := range s.streams {
		keys = append(keys, key)
	}
	s.mu.Unlock()

	for _, key := range keys {
		s.endStream(key)
	}
	s.stopOnce.Do(func() { close(s.stop) })
	if s.tcpMux != nil {
		_ = s.tcpMux.Close()
	}
	return s.udpMux.Close()
}

// ---------------------------------------------------------------------------
// HTTP helpers

func randomID() string {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

func httpError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, message+"\n")
}

func writeJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func (s *Server) cors(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" && s.isOriginAllowed(origin) {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Add("Vary", "Origin")
			w.Header().Set("Access-Control-Expose-Headers", "Location")
		}
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "POST, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
			w.Header().Set("Access-Control-Max-Age", "600")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func (s *Server) isOriginAllowed(origin string) bool {
	for _, allowed := range s.cfg.AllowedOrigins {
		if allowed == "*" || strings.EqualFold(allowed, origin) {
			return true
		}
	}
	return false
}

func (s *Server) requireAdmin(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		token, ok := bearerToken(r)
		if !ok || subtle.ConstantTimeCompare([]byte(token), []byte(s.cfg.AdminSecret)) != 1 {
			httpError(w, http.StatusUnauthorized, "bad admin secret")
			return
		}
		next(w, r)
	}
}

func readSDP(w http.ResponseWriter, r *http.Request) (string, error) {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64*1024))
	if err != nil {
		return "", err
	}
	if len(body) == 0 {
		return "", errors.New("empty body")
	}
	return string(body), nil
}

func writeAnswer(w http.ResponseWriter, sessionID, answer string) {
	// Relative to /publish/{key} and /watch/{key}, so that it keeps working
	// when the gateway is served under a path prefix by a reverse proxy.
	w.Header().Set("Location", "../sessions/"+sessionID)
	w.Header().Set("Content-Type", "application/sdp")
	w.WriteHeader(http.StatusCreated)
	_, _ = io.WriteString(w, answer)
}

// ---------------------------------------------------------------------------
// PeerConnections

func (s *Server) newPeerConnection(codecs codecSet) (*webrtc.PeerConnection, error) {
	m := &webrtc.MediaEngine{}
	for kind, codec := range codecs {
		if err := m.RegisterCodec(codec, kind); err != nil {
			return nil, err
		}
	}
	// NACK generator and responder, RTCP reports, TWCC feedback (so that publishers'
	// bandwidth estimation can ramp up) and the mid/rid header extensions.
	registry := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(m, registry); err != nil {
		return nil, err
	}
	api := webrtc.NewAPI(
		webrtc.WithMediaEngine(m),
		webrtc.WithInterceptorRegistry(registry),
		webrtc.WithSettingEngine(s.settingEngine),
	)
	return api.NewPeerConnection(webrtc.Configuration{})
}

// negotiate applies the offer and returns the complete answer, including the
// gateway's candidates (there's no trickle ICE).
func negotiate(pc *webrtc.PeerConnection, offer string) (string, error) {
	if err := pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: offer}); err != nil {
		return "", err
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return "", err
	}
	gatheringComplete := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(answer); err != nil {
		return "", err
	}
	select {
	case <-gatheringComplete:
	case <-time.After(5 * time.Second):
		return "", errors.New("timed out gathering candidates")
	}
	return pc.LocalDescription().SDP, nil
}

func negotiationErrorStatus(err error) int {
	if errors.Is(err, webrtc.ErrUnsupportedCodec) || errors.Is(err, errNoCommonCodec) {
		return http.StatusUnsupportedMediaType
	}
	return http.StatusBadRequest
}

// ---------------------------------------------------------------------------
// Publishers

func (s *Server) handlePublish(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	claims, status, err := s.verifyToken(r, key, rolePublish)
	if err != nil {
		httpError(w, status, err.Error())
		return
	}
	offer, err := readSDP(w, r)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}
	codecs, err := selectPublisherCodecs(offer)
	if err != nil {
		httpError(w, negotiationErrorStatus(err), err.Error())
		return
	}

	pc, err := s.newPeerConnection(codecs)
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	sess := &session{
		id:            randomID(),
		role:          rolePublish,
		userID:        claims.Subject,
		pc:            pc,
		startedKinds:  map[webrtc.RTPCodecType]bool{},
		expectedKinds: len(codecs),
	}
	pc.OnTrack(func(remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		s.onPublisherTrack(sess, remote, receiver)
	})
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		s.onPublisherStateChange(sess, state)
	})

	answer, err := negotiate(pc, offer)
	if err != nil {
		_ = pc.Close()
		httpError(w, negotiationErrorStatus(err), err.Error())
		return
	}

	var toClose []*session
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = pc.Close()
		httpError(w, http.StatusServiceUnavailable, "shutting down")
		return
	}
	st := s.streams[key]
	if st == nil {
		st = &stream{key: key, watchers: map[string]*session{}}
		s.streams[key] = st
	}
	// A new publisher replaces the previous one: that's how a reconnecting client
	// gets its stream back.
	if old := st.publisher.Load(); old != nil {
		s.log.Info("publisher replaced", "stream", key, "oldSession", old.id, "newSession", sess.id)
		toClose = append(toClose, s.detachSessionLocked(old))
	}
	if st.tracks == nil || !sameCodecs(st.codecs, codecs) {
		tracks := map[webrtc.RTPCodecType]*forwardTrack{}
		for kind, codec := range codecs {
			track, err := newForwardTrack(kind, codec)
			if err != nil {
				s.mu.Unlock()
				_ = pc.Close()
				httpError(w, http.StatusInternalServerError, err.Error())
				return
			}
			tracks[kind] = track
		}
		// Watchers of the previous tracks can't switch codec without renegotiating:
		// close them, their clients reconnect.
		for _, watcher := range st.watchers {
			toClose = append(toClose, s.detachSessionLocked(watcher))
		}
		st.tracks = tracks
		st.codecs = codecs
		st.generation++
	}
	if st.orphanTimer != nil {
		st.orphanTimer.Stop()
		st.orphanTimer = nil
	}
	// The metadata of the most recent grant wins. The backend issues each grant with
	// its current view of the stream, and re-sends it with PUT .../metadata when the
	// publisher connects, in case it changed since the grant.
	if hasMetadata(claims.Meta) {
		st.metadata = claims.Meta
	}
	sess.stream = st
	sess.tracks = st.tracks
	st.publisher.Store(sess)
	st.ready = false
	s.sessions[sess.id] = sess
	sess.connectTimer = time.AfterFunc(s.cfg.PublisherConnectTimeout, func() {
		s.mu.Lock()
		timedOut := !sess.announced && !sess.ended
		s.mu.Unlock()
		if timedOut {
			s.log.Info("publisher didn't connect in time", "stream", key, "session", sess.id)
			s.removePublisher(sess)
		}
	})
	s.mu.Unlock()

	for _, c := range toClose {
		c.close()
	}

	s.log.Info("publisher session created", "stream", key, "session", sess.id, "user", sess.userID, "codecs", codecNames(codecs))
	writeAnswer(w, sess.id, answer)
}

func codecNames(codecs codecSet) []string {
	names := []string{}
	for _, c := range codecs {
		names = append(names, c.MimeType)
	}
	return names
}

// detachSessionLocked removes a session from the server's maps, marking it as ended
// so that no events are sent for it. It must be called with s.mu held; the caller
// must close the returned session after releasing the lock.
func (s *Server) detachSessionLocked(sess *session) *session {
	sess.ended = true
	sess.stopTimersLocked()
	delete(s.sessions, sess.id)
	if st := sess.stream; st != nil {
		if sess.role == rolePublish {
			if st.publisher.Load() == sess {
				st.publisher.Store(nil)
				st.ready = false
			}
		} else {
			delete(st.watchers, sess.id)
		}
	}
	return sess
}

func (s *Server) onPublisherTrack(sess *session, remote *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
	kind := remote.Kind()

	s.mu.Lock()
	track := sess.tracks[kind]
	duplicate := sess.startedKinds[kind]
	if !duplicate {
		sess.startedKinds[kind] = true
	}
	s.mu.Unlock()

	if kind == webrtc.RTPCodecTypeVideo && !duplicate {
		sess.videoSSRC.Store(uint32(remote.SSRC()))
	}

	// Drain RTCP (sender reports), so that the interceptors process it.
	go func() {
		for {
			if _, _, err := receiver.ReadRTCP(); err != nil {
				return
			}
		}
	}()

	s.maybePublisherReady(sess, false)

	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			return
		}
		if track == nil || duplicate {
			continue // only the first track of each kind is forwarded
		}
		track.forward(sess.stream, sess, pkt)
	}
}

func (s *Server) onPublisherStateChange(sess *session, state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateConnected:
		s.mu.Lock()
		sess.connected = true
		s.mu.Unlock()
		s.maybePublisherReady(sess, false)
	case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
		s.removePublisher(sess)
	}
}

// maybePublisherReady marks the stream as ready, and tells the backend, once the
// publisher is connected and media for every track it announced has arrived. If some
// track doesn't start within ReadyFallbackDelay after the first one, the stream is
// marked as ready anyway (force=true).
func (s *Server) maybePublisherReady(sess *session, force bool) {
	s.mu.Lock()
	if sess.ended || sess.announced || !sess.connected || len(sess.startedKinds) == 0 {
		s.mu.Unlock()
		return
	}
	if !force && len(sess.startedKinds) < sess.expectedKinds {
		if sess.readyTimer == nil {
			sess.readyTimer = time.AfterFunc(s.cfg.ReadyFallbackDelay, func() { s.maybePublisherReady(sess, true) })
		}
		s.mu.Unlock()
		return
	}
	sess.announced = true
	sess.stopTimersLocked()
	st := sess.stream
	if st.publisher.Load() == sess {
		st.ready = true
		st.announced = true
	}
	s.mu.Unlock()

	s.log.Info("publisher connected", "stream", st.key, "session", sess.id, "user", sess.userID)
	s.sendEvent(Event{Type: EventPublisherConnected, StreamKey: st.key, SessionID: sess.id, UserID: sess.userID})
}

// removePublisher handles a publisher whose connection failed, closed, or never got
// established. The stream (and its watchers) survives for OrphanStreamTimeout, giving
// the client time to reconnect, or the backend time to end it.
func (s *Server) removePublisher(sess *session) {
	s.mu.Lock()
	if sess.ended {
		s.mu.Unlock()
		return
	}
	notify := sess.announced
	st := sess.stream
	s.detachSessionLocked(sess)
	if st == nil {
		// Failed before being registered in a stream.
		s.mu.Unlock()
		sess.close()
		return
	}
	if st != nil && st.publisher.Load() == nil && st.orphanTimer == nil && s.streams[st.key] == st {
		st.orphanTimer = time.AfterFunc(s.cfg.OrphanStreamTimeout, func() {
			s.mu.Lock()
			orphan := s.streams[st.key] == st && st.publisher.Load() == nil
			s.mu.Unlock()
			if orphan {
				s.log.Info("ending stream without publisher", "stream", st.key)
				s.endStream(st.key)
			}
		})
	}
	s.mu.Unlock()
	sess.close()

	s.log.Info("publisher disconnected", "stream", st.key, "session", sess.id, "user", sess.userID)
	if notify {
		s.sendEvent(Event{Type: EventPublisherDisconnected, StreamKey: st.key, SessionID: sess.id, UserID: sess.userID})
	}
}

// requestKeyframe asks the publisher for a keyframe, at most once per
// KeyframeMinInterval. Requests made too early are delayed, not dropped, so that a
// watcher that just joined always gets a keyframe soon.
func (s *Server) requestKeyframe(st *stream) {
	st.keyframeMu.Lock()
	defer st.keyframeMu.Unlock()
	if st.keyframeTimer != nil {
		return // a request is already scheduled
	}
	wait := time.Until(st.lastKeyframeReq.Add(s.cfg.KeyframeMinInterval))
	if wait <= 0 {
		st.lastKeyframeReq = time.Now()
		go s.sendPLI(st)
		return
	}
	st.keyframeTimer = time.AfterFunc(wait, func() {
		st.keyframeMu.Lock()
		st.keyframeTimer = nil
		st.lastKeyframeReq = time.Now()
		st.keyframeMu.Unlock()
		s.sendPLI(st)
	})
}

func (s *Server) sendPLI(st *stream) {
	publisher := st.publisher.Load()
	if publisher == nil {
		return
	}
	ssrc := publisher.videoSSRC.Load()
	if ssrc == 0 {
		return
	}
	if err := publisher.pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: ssrc}}); err != nil {
		s.log.Debug("sending PLI failed", "stream", st.key, "error", err)
	}
}

// ---------------------------------------------------------------------------
// Watchers

func (s *Server) handleWatch(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	claims, status, err := s.verifyToken(r, key, roleWatch)
	if err != nil {
		httpError(w, status, err.Error())
		return
	}
	offer, err := readSDP(w, r)
	if err != nil {
		httpError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.mu.Lock()
	if s.isWatchTokenRevokedLocked(key, claims) {
		s.mu.Unlock()
		httpError(w, http.StatusForbidden, errRevokedToken.Error())
		return
	}
	st := s.streams[key]
	if st == nil || !st.ready {
		s.mu.Unlock()
		httpError(w, http.StatusConflict, "no live publisher for this stream")
		return
	}
	codecs := st.codecs
	generation := st.generation
	tracks := make([]*forwardTrack, 0, len(st.tracks))
	for _, track := range st.tracks {
		tracks = append(tracks, track)
	}
	s.mu.Unlock()

	if err := checkWatcherOffer(offer, codecs); err != nil {
		httpError(w, negotiationErrorStatus(err), err.Error())
		return
	}

	pc, err := s.newPeerConnection(watcherCodecs(codecs))
	if err != nil {
		httpError(w, http.StatusInternalServerError, err.Error())
		return
	}
	sess := &session{
		id:     randomID(),
		role:   roleWatch,
		userID: claims.Subject,
		stream: st,
		pc:     pc,
	}
	for _, track := range tracks {
		sender, err := pc.AddTrack(track.local)
		if err != nil {
			_ = pc.Close()
			httpError(w, http.StatusInternalServerError, err.Error())
			return
		}
		go s.readWatcherRTCP(st, sender, track.local.Kind())
	}
	pc.OnConnectionStateChange(func(state webrtc.PeerConnectionState) {
		s.onWatcherStateChange(sess, state)
	})

	answer, err := negotiate(pc, offer)
	if err != nil {
		_ = pc.Close()
		httpError(w, negotiationErrorStatus(err), err.Error())
		return
	}

	var toClose []*session
	s.mu.Lock()
	if s.closed || s.streams[key] != st || st.generation != generation {
		s.mu.Unlock()
		_ = pc.Close()
		httpError(w, http.StatusConflict, "the stream changed, try again")
		return
	}
	// Checked again: the user may have been kicked while the offer was negotiated.
	if s.isWatchTokenRevokedLocked(key, claims) {
		s.mu.Unlock()
		_ = pc.Close()
		httpError(w, http.StatusForbidden, errRevokedToken.Error())
		return
	}
	// One watcher session per user and stream: a new one replaces the old one.
	for _, other := range st.watchers {
		if other.userID == sess.userID {
			toClose = append(toClose, s.detachSessionLocked(other))
		}
	}
	st.watchers[sess.id] = sess
	s.sessions[sess.id] = sess
	sess.connectTimer = time.AfterFunc(s.cfg.WatcherConnectTimeout, func() {
		s.mu.Lock()
		timedOut := !sess.connected && !sess.ended
		s.mu.Unlock()
		if timedOut {
			s.log.Info("watcher didn't connect in time", "stream", key, "session", sess.id)
			s.removeWatcher(sess)
		}
	})
	s.mu.Unlock()

	for _, c := range toClose {
		c.close()
	}

	s.log.Info("watcher session created", "stream", key, "session", sess.id, "user", sess.userID)
	writeAnswer(w, sess.id, answer)
}

func (s *Server) readWatcherRTCP(st *stream, sender *webrtc.RTPSender, kind webrtc.RTPCodecType) {
	for {
		packets, _, err := sender.ReadRTCP()
		if err != nil {
			return
		}
		if kind != webrtc.RTPCodecTypeVideo {
			continue
		}
		for _, packet := range packets {
			switch packet.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				s.requestKeyframe(st)
			}
		}
	}
}

func (s *Server) onWatcherStateChange(sess *session, state webrtc.PeerConnectionState) {
	switch state {
	case webrtc.PeerConnectionStateConnected:
		s.mu.Lock()
		sess.connected = true
		sess.stopTimersLocked()
		s.mu.Unlock()
		// Send the new watcher a keyframe as soon as possible.
		s.requestKeyframe(sess.stream)
	case webrtc.PeerConnectionStateFailed, webrtc.PeerConnectionStateClosed:
		s.removeWatcher(sess)
	}
}

func (s *Server) removeWatcher(sess *session) {
	s.mu.Lock()
	if sess.ended {
		s.mu.Unlock()
		return
	}
	s.detachSessionLocked(sess)
	s.mu.Unlock()
	sess.close()
	s.log.Info("watcher disconnected", "stream", sess.stream.key, "session", sess.id, "user", sess.userID)
}

// ---------------------------------------------------------------------------
// Sessions, streams and admin API

func (s *Server) handleDeleteSession(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	s.mu.Lock()
	sess := s.sessions[id]
	s.mu.Unlock()
	if sess == nil {
		// Already gone, e.g. the backend ended the stream before the client's DELETE
		// arrived (which is what normally happens when a streamer stops). Session IDs
		// are random, so answering 204 doesn't reveal anything.
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if sess.role == rolePublish {
		// The publisher stopped streaming: end the whole stream.
		s.log.Info("publisher ended its stream", "stream", sess.stream.key, "session", sess.id)
		s.mu.Lock()
		current := sess.stream.publisher.Load() == sess
		s.mu.Unlock()
		if current {
			s.endStream(sess.stream.key)
		} else {
			s.removePublisher(sess)
		}
	} else {
		s.removeWatcher(sess)
	}
	w.WriteHeader(http.StatusNoContent)
}

// endStream closes the publisher and all watchers of a stream. No events are sent.
func (s *Server) endStream(key string) bool {
	s.mu.Lock()
	st := s.streams[key]
	if st == nil {
		s.mu.Unlock()
		return false
	}
	delete(s.streams, key)
	var toClose []*session
	if publisher := st.publisher.Load(); publisher != nil {
		toClose = append(toClose, s.detachSessionLocked(publisher))
	}
	for _, watcher := range st.watchers {
		toClose = append(toClose, s.detachSessionLocked(watcher))
	}
	if st.orphanTimer != nil {
		st.orphanTimer.Stop()
	}
	s.mu.Unlock()

	for _, c := range toClose {
		c.close()
	}
	s.log.Info("stream ended", "stream", key, "closedSessions", len(toClose))
	return true
}

func (s *Server) handleEndStream(w http.ResponseWriter, r *http.Request) {
	s.endStream(r.PathValue("key"))
	w.WriteHeader(http.StatusNoContent)
}

// Closing the sessions of a kicked watcher isn't enough: the watch tokens the user
// already has are valid for a few more seconds, and would let the user connect again.
// So a kick also revokes them: the backend sends with the kick its current time
// (issuedBefore, in milliseconds on its own clock), and watch tokens of that user for
// that stream issued at or before that time are rejected. Tokens issued after the kick,
// for example when the user is allowed to watch again, are accepted.
//
// A revocation is kept for watchTokenRevocationRetention, much longer than the tokens
// issued by the backend are valid, then forgotten.
const watchTokenRevocationRetention = 2 * time.Minute

var errRevokedToken = errors.New("token revoked")

type watchTokenRevocation struct {
	issuedBeforeMs int64     // backend clock
	recordedAt     time.Time // gateway clock, for pruning
}

func watchTokenRevocationKey(streamKey, userID string) string {
	return streamKey + "|" + userID
}

func (s *Server) isWatchTokenRevokedLocked(streamKey string, claims *TokenClaims) bool {
	revocation, ok := s.revokedWatchTokens[watchTokenRevocationKey(streamKey, claims.Subject)]
	return ok && claims.IssuedAtMs <= revocation.issuedBeforeMs
}

func (s *Server) pruneWatchTokenRevocationsLocked(now time.Time) {
	for key, revocation := range s.revokedWatchTokens {
		if now.Sub(revocation.recordedAt) > watchTokenRevocationRetention {
			delete(s.revokedWatchTokens, key)
		}
	}
}

func (s *Server) handleKickWatcher(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	userID := r.PathValue("userId")
	// Without issuedBefore (an older backend) the user's sessions are closed but its
	// tokens aren't revoked.
	var issuedBeforeMs int64
	hasIssuedBefore := false
	if value := r.URL.Query().Get("issuedBefore"); value != "" {
		parsed, err := strconv.ParseInt(value, 10, 64)
		if err != nil {
			httpError(w, http.StatusBadRequest, "invalid issuedBefore")
			return
		}
		issuedBeforeMs, hasIssuedBefore = parsed, true
	}
	var toClose []*session
	s.mu.Lock()
	if hasIssuedBefore {
		revocationKey := watchTokenRevocationKey(key, userID)
		// Kicks can arrive out of order: keep the latest.
		if previous, ok := s.revokedWatchTokens[revocationKey]; !ok || previous.issuedBeforeMs < issuedBeforeMs {
			s.revokedWatchTokens[revocationKey] = watchTokenRevocation{issuedBeforeMs: issuedBeforeMs, recordedAt: time.Now()}
		}
	}
	if st := s.streams[key]; st != nil {
		for _, watcher := range st.watchers {
			if watcher.userID == userID {
				toClose = append(toClose, s.detachSessionLocked(watcher))
			}
		}
	}
	s.mu.Unlock()
	for _, c := range toClose {
		c.close()
	}
	if len(toClose) > 0 {
		s.log.Info("watcher kicked", "stream", key, "user", userID)
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, map[string]any{
		"status":     "ok",
		"instanceId": s.instanceID,
		"startedAt":  s.startedAt.UTC().Format(time.RFC3339),
	})
}

// Stats is the response of GET /admin/stats.
type Stats struct {
	InstanceID   string        `json:"instanceId"`
	StreamCount  int           `json:"streamCount"`
	WatcherCount int           `json:"watcherCount"`
	BitrateIn    uint64        `json:"bitrateIn"`  // bits per second received from publishers
	BitrateOut   uint64        `json:"bitrateOut"` // estimate: bitrate of each stream times its watchers
	Streams      []StreamStats `json:"streams"`
}

type StreamStats struct {
	StreamKey string         `json:"streamKey"`
	Publisher *SessionStats  `json:"publisher"`
	Ready     bool           `json:"ready"`
	Watchers  []SessionStats `json:"watchers"`
	Tracks    []TrackStats   `json:"tracks"`
}

type SessionStats struct {
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
	Connected bool   `json:"connected"`
}

type TrackStats struct {
	Kind    string `json:"kind"`
	Codec   string `json:"codec"`
	Bitrate uint64 `json:"bitrate"`
}

func (s *Server) collectStats() Stats {
	s.mu.Lock()
	defer s.mu.Unlock()
	stats := Stats{InstanceID: s.instanceID, StreamCount: len(s.streams), Streams: []StreamStats{}}
	for key, st := range s.streams {
		ss := StreamStats{StreamKey: key, Ready: st.ready, Watchers: []SessionStats{}, Tracks: []TrackStats{}}
		if publisher := st.publisher.Load(); publisher != nil {
			ss.Publisher = &SessionStats{SessionID: publisher.id, UserID: publisher.userID, Connected: publisher.connected}
		}
		for _, watcher := range st.watchers {
			ss.Watchers = append(ss.Watchers, SessionStats{SessionID: watcher.id, UserID: watcher.userID, Connected: watcher.connected})
		}
		var streamBitrate uint64
		for kind, track := range st.tracks {
			bitrate := track.bitrate.Load()
			streamBitrate += bitrate
			ss.Tracks = append(ss.Tracks, TrackStats{Kind: kind.String(), Codec: track.codec.MimeType, Bitrate: bitrate})
		}
		stats.WatcherCount += len(st.watchers)
		stats.BitrateIn += streamBitrate
		stats.BitrateOut += streamBitrate * uint64(len(st.watchers))
		stats.Streams = append(stats.Streams, ss)
	}
	return stats
}

func (s *Server) handleStats(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.collectStats())
}

// StreamList is the response of GET /admin/streams: what a restarted backend needs
// to rebuild its stream slots.
type StreamList struct {
	InstanceID string       `json:"instanceId"`
	Streams    []StreamInfo `json:"streams"`
}

type StreamInfo struct {
	StreamKey string `json:"streamKey"`
	// Ready: the current publisher is connected and sending media.
	Ready bool `json:"ready"`
	// Announced: some publisher of this stream has been ready at least once (the
	// backend has been sent publisher-connected for it).
	Announced bool `json:"announced"`
	// Publisher is the current publisher session (it may still be connecting), or
	// null if the publisher went away and the stream is waiting for it to reconnect.
	Publisher *SessionStats  `json:"publisher"`
	Watchers  []SessionStats `json:"watchers"`
	// Metadata is the backend's opaque JSON value, or null if it never sent one.
	Metadata json.RawMessage `json:"metadata"`
}

func (s *Server) listStreams() StreamList {
	s.mu.Lock()
	defer s.mu.Unlock()
	list := StreamList{InstanceID: s.instanceID, Streams: []StreamInfo{}}
	for key, st := range s.streams {
		info := StreamInfo{StreamKey: key, Ready: st.ready, Announced: st.announced, Watchers: []SessionStats{}}
		if publisher := st.publisher.Load(); publisher != nil {
			info.Publisher = &SessionStats{SessionID: publisher.id, UserID: publisher.userID, Connected: publisher.connected}
		}
		for _, watcher := range st.watchers {
			info.Watchers = append(info.Watchers, SessionStats{SessionID: watcher.id, UserID: watcher.userID, Connected: watcher.connected})
		}
		if hasMetadata(st.metadata) {
			info.Metadata = st.metadata
		} else {
			info.Metadata = json.RawMessage("null")
		}
		list.Streams = append(list.Streams, info)
	}
	return list
}

func (s *Server) handleListStreams(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, s.listStreams())
}

const maxMetadataSize = 64 * 1024

func hasMetadata(meta json.RawMessage) bool {
	trimmed := strings.TrimSpace(string(meta))
	return trimmed != "" && trimmed != "null"
}

// handlePutMetadata replaces a stream's metadata. 404 if the stream doesn't exist
// (yet): the backend sends the metadata again when the publisher connects.
func (s *Server) handlePutMetadata(w http.ResponseWriter, r *http.Request) {
	key := r.PathValue("key")
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxMetadataSize))
	if err != nil {
		httpError(w, http.StatusRequestEntityTooLarge, err.Error())
		return
	}
	if !json.Valid(body) {
		httpError(w, http.StatusBadRequest, "metadata must be valid JSON")
		return
	}
	s.mu.Lock()
	st := s.streams[key]
	if st != nil {
		st.metadata = json.RawMessage(body)
	}
	s.mu.Unlock()
	if st == nil {
		httpError(w, http.StatusNotFound, "no such stream")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) statsLoop() {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-s.stop:
			return
		case now := <-ticker.C:
			s.mu.Lock()
			s.pruneWatchTokenRevocationsLocked(now)
			for _, st := range s.streams {
				for _, track := range st.tracks {
					total := track.totalBits.Load()
					track.bitrate.Store(total - track.lastTotalBits)
					track.lastTotalBits = total
				}
			}
			s.mu.Unlock()
		}
	}
}

// ---------------------------------------------------------------------------
// Webhook

func (s *Server) sendEvent(event Event) {
	if s.cfg.WebhookURL == "" {
		return
	}
	go func() {
		body, _ := json.Marshal(event)
		for attempt := 1; attempt <= 3; attempt++ {
			err := s.postEvent(body)
			if err == nil {
				return
			}
			s.log.Warn("webhook call failed", "type", event.Type, "stream", event.StreamKey, "attempt", attempt, "error", err)
			select {
			case <-s.stop:
				return
			case <-time.After(time.Duration(attempt) * time.Second):
			}
		}
	}()
}

func (s *Server) postEvent(body []byte) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.WebhookURL, strings.NewReader(string(body)))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.cfg.AdminSecret)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}
