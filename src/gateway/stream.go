package gateway

import (
	"encoding/json"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// stream is one stream key: at most one publisher, any number of watchers.
//
// Fields marked "guarded by Server.mu" must only be accessed with the server's mutex
// held. The RTP forwarding path doesn't take that mutex.
type stream struct {
	key string

	// Current publisher session (may still be connecting). Written with Server.mu
	// held, read without it by the forwarding goroutines.
	publisher atomic.Pointer[session]

	ready       bool                                  // guarded by Server.mu: the current publisher is connected and sending media
	announced   bool                                  // guarded by Server.mu: some publisher of this stream has been ready at least once
	metadata    json.RawMessage                       // guarded by Server.mu: opaque, set by the backend (see TokenClaims.Meta)
	codecs      codecSet                              // guarded by Server.mu
	tracks      map[webrtc.RTPCodecType]*forwardTrack // guarded by Server.mu
	generation  int                                   // guarded by Server.mu: incremented whenever tracks are replaced
	watchers    map[string]*session                   // guarded by Server.mu, by session id
	orphanTimer *time.Timer                           // guarded by Server.mu

	keyframeMu      sync.Mutex
	lastKeyframeReq time.Time
	keyframeTimer   *time.Timer
}

// session is a publisher's or a watcher's PeerConnection.
type session struct {
	id     string
	role   string
	userID string
	stream *stream
	pc     *webrtc.PeerConnection
	tracks map[webrtc.RTPCodecType]*forwardTrack // publisher only

	videoSSRC atomic.Uint32 // publisher only: remote video SSRC, used to send PLIs

	// guarded by Server.mu
	connected     bool
	announced     bool // publisher only: publisher-connected has been sent
	ended         bool // removed from the server: no more events must be sent for it
	startedKinds  map[webrtc.RTPCodecType]bool
	expectedKinds int
	connectTimer  *time.Timer
	readyTimer    *time.Timer

	closeOnce sync.Once
}

func (s *session) close() {
	s.closeOnce.Do(func() {
		_ = s.pc.Close()
	})
}

// stopTimersLocked must be called with Server.mu held.
func (s *session) stopTimersLocked() {
	if s.connectTimer != nil {
		s.connectTimer.Stop()
	}
	if s.readyTimer != nil {
		s.readyTimer.Stop()
	}
}

// forwardTrack is the local track watchers attach to. Packets from the current
// publisher are copied into it. When the publisher is replaced (a reconnecting
// client), sequence numbers and timestamps are rewritten so that watchers see one
// continuous stream.
type forwardTrack struct {
	local     *webrtc.TrackLocalStaticRTP
	codec     webrtc.RTPCodecParameters
	tsStep    uint32 // timestamp gap inserted when switching source
	totalBits atomic.Uint64

	mu        sync.Mutex
	source    *session
	seqOffset uint16
	tsOffset  uint32
	lastSeq   uint16
	lastTS    uint32
	started   bool

	// updated by the maintenance loop
	lastTotalBits uint64
	bitrate       atomic.Uint64
}

func newForwardTrack(kind webrtc.RTPCodecType, codec webrtc.RTPCodecParameters) (*forwardTrack, error) {
	// All tracks share the same stream id, so browsers put audio and video in the
	// same MediaStream.
	local, err := webrtc.NewTrackLocalStaticRTP(codec.RTPCodecCapability, kind.String(), "gikopoi")
	if err != nil {
		return nil, err
	}
	step := uint32(960) // 20 ms of 48 kHz audio
	if kind == webrtc.RTPCodecTypeVideo {
		step = codec.ClockRate / 30
	}
	return &forwardTrack{local: local, codec: codec, tsStep: step}, nil
}

func (t *forwardTrack) forward(st *stream, from *session, pkt *rtp.Packet) {
	t.mu.Lock()
	defer t.mu.Unlock()

	if st.publisher.Load() != from {
		return // a replaced publisher still delivering its last packets
	}

	if !t.started {
		t.started = true
		t.source = from
	} else if t.source != from {
		t.source = from
		t.seqOffset = t.lastSeq + 1 - pkt.SequenceNumber
		t.tsOffset = t.lastTS + t.tsStep - pkt.Timestamp
	}
	pkt.SequenceNumber += t.seqOffset
	pkt.Timestamp += t.tsOffset
	if int16(pkt.SequenceNumber-t.lastSeq) > 0 || t.lastSeq == 0 {
		t.lastSeq = pkt.SequenceNumber
		t.lastTS = pkt.Timestamp
	}

	// Header extension ids were negotiated with the publisher and mean nothing (or
	// something else) to the watchers.
	pkt.Header.Extension = false
	pkt.Header.ExtensionProfile = 0
	pkt.Header.Extensions = nil

	t.totalBits.Add(uint64(len(pkt.Payload)+pkt.Header.MarshalSize()) * 8)
	// Errors here only mean that some watcher's connection is closing.
	_ = t.local.WriteRTP(pkt)
}
