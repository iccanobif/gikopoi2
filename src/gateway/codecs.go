package gateway

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"
)

// errNoCommonCodec is returned when an offer contains no codec the gateway (or the
// stream's publisher) can use. It is mapped to HTTP 415.
var errNoCommonCodec = errors.New("no codec in common")

// codecSet is the codec chosen for each kind of media in a stream.
type codecSet map[webrtc.RTPCodecType]webrtc.RTPCodecParameters

// Supported codecs, by lowercase encoding name. The value is the canonical spelling
// used in pion mime types.
var supportedCodecs = map[webrtc.RTPCodecType]map[string]string{
	webrtc.RTPCodecTypeAudio: {"opus": "opus"},
	webrtc.RTPCodecTypeVideo: {"vp8": "VP8", "h264": "H264"},
}

type offeredCodec struct {
	payloadType uint8
	name        string // canonical encoding name, e.g. "VP8"
	clockRate   uint32
	channels    uint16
	fmtp        string
}

type offeredMedia struct {
	kind      webrtc.RTPCodecType
	direction string // sendrecv, sendonly, recvonly or inactive
	rejected  bool   // port 0
	codecs    []offeredCodec
}

func (m offeredMedia) sends() bool {
	return !m.rejected && (m.direction == "sendrecv" || m.direction == "sendonly")
}

func (m offeredMedia) receives() bool {
	return !m.rejected && (m.direction == "sendrecv" || m.direction == "recvonly")
}

// parseOfferMedia extracts, for every audio and video media section of an SDP, its
// direction and the codecs it offers, in order of preference.
func parseOfferMedia(offer string) ([]offeredMedia, error) {
	var desc sdp.SessionDescription
	if err := desc.UnmarshalString(offer); err != nil {
		return nil, fmt.Errorf("invalid SDP: %w", err)
	}

	result := []offeredMedia{}
	for _, md := range desc.MediaDescriptions {
		kind := webrtc.NewRTPCodecType(md.MediaName.Media)
		if kind == 0 {
			continue // application (data channels) or unknown
		}
		media := offeredMedia{
			kind:      kind,
			direction: "sendrecv",
			rejected:  md.MediaName.Port.Value == 0,
		}

		rtpmaps := map[uint8]offeredCodec{}
		fmtps := map[uint8]string{}
		for _, attr := range md.Attributes {
			switch attr.Key {
			case "sendrecv", "sendonly", "recvonly", "inactive":
				media.direction = attr.Key
			case "rtpmap":
				pt, rest, ok := splitPayloadType(attr.Value)
				if !ok {
					continue
				}
				// rest is like "opus/48000/2" or "VP8/90000"
				parts := strings.Split(rest, "/")
				canonical, supported := supportedCodecs[kind][strings.ToLower(parts[0])]
				if !supported || len(parts) < 2 {
					continue
				}
				clockRate, err := strconv.ParseUint(parts[1], 10, 32)
				if err != nil {
					continue
				}
				codec := offeredCodec{payloadType: pt, name: canonical, clockRate: uint32(clockRate)}
				if len(parts) > 2 {
					if channels, err := strconv.ParseUint(parts[2], 10, 16); err == nil {
						codec.channels = uint16(channels)
					}
				}
				rtpmaps[pt] = codec
			case "fmtp":
				pt, rest, ok := splitPayloadType(attr.Value)
				if ok {
					fmtps[pt] = rest
				}
			}
		}

		// The order of the formats in the m= line is the order of preference.
		for _, format := range md.MediaName.Formats {
			pt, err := strconv.ParseUint(format, 10, 8)
			if err != nil {
				continue
			}
			codec, ok := rtpmaps[uint8(pt)]
			if !ok {
				continue
			}
			codec.fmtp = fmtps[uint8(pt)]
			media.codecs = append(media.codecs, codec)
		}
		result = append(result, media)
	}
	return result, nil
}

func splitPayloadType(value string) (uint8, string, bool) {
	ptString, rest, found := strings.Cut(value, " ")
	if !found {
		return 0, "", false
	}
	pt, err := strconv.ParseUint(ptString, 10, 8)
	if err != nil {
		return 0, "", false
	}
	return uint8(pt), strings.TrimSpace(rest), true
}

func fmtpParam(fmtp, key string) string {
	for _, part := range strings.Split(fmtp, ";") {
		k, v, _ := strings.Cut(strings.TrimSpace(part), "=")
		if strings.EqualFold(k, key) {
			return v
		}
	}
	return ""
}

func h264PacketizationMode(fmtp string) string {
	mode := fmtpParam(fmtp, "packetization-mode")
	if mode == "" {
		return "0"
	}
	return mode
}

// selectPublisherCodecs picks, for each kind of media the publisher sends, the first
// supported codec in the publisher's order of preference. H.264 variants with
// packetization-mode=1 are preferred, since mode 0 can't carry large frames well.
func selectPublisherCodecs(offer string) (codecSet, error) {
	media, err := parseOfferMedia(offer)
	if err != nil {
		return nil, err
	}

	result := codecSet{}
	for _, m := range media {
		if !m.sends() {
			continue
		}
		if _, alreadyChosen := result[m.kind]; alreadyChosen {
			continue // only the first track of each kind is forwarded
		}
		chosen, ok := pickCodec(m.codecs)
		if !ok {
			continue
		}
		result[m.kind] = toCodecParameters(m.kind, chosen)
	}

	if len(result) == 0 {
		return nil, errNoCommonCodec
	}
	return result, nil
}

func pickCodec(codecs []offeredCodec) (offeredCodec, bool) {
	for _, c := range codecs {
		if c.name == "H264" && h264PacketizationMode(c.fmtp) != "1" {
			continue
		}
		return c, true
	}
	if len(codecs) > 0 {
		return codecs[0], true
	}
	return offeredCodec{}, false
}

func toCodecParameters(kind webrtc.RTPCodecType, c offeredCodec) webrtc.RTPCodecParameters {
	return webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType:    kind.String() + "/" + c.name,
			ClockRate:   c.clockRate,
			Channels:    c.channels,
			SDPFmtpLine: c.fmtp,
		},
		PayloadType: webrtc.PayloadType(c.payloadType),
	}
}

// checkWatcherOffer verifies that a watcher's offer can receive every kind of media
// of the stream with the codec the publisher uses.
func checkWatcherOffer(offer string, codecs codecSet) error {
	media, err := parseOfferMedia(offer)
	if err != nil {
		return err
	}
	for kind, publisherCodec := range codecs {
		if !watcherCanReceive(media, kind, publisherCodec) {
			return fmt.Errorf("%w: watcher can't receive %s", errNoCommonCodec, publisherCodec.MimeType)
		}
	}
	return nil
}

func watcherCanReceive(media []offeredMedia, kind webrtc.RTPCodecType, publisherCodec webrtc.RTPCodecParameters) bool {
	for _, m := range media {
		if m.kind != kind || !m.receives() {
			continue
		}
		for _, c := range m.codecs {
			if !strings.EqualFold(kind.String()+"/"+c.name, publisherCodec.MimeType) {
				continue
			}
			if c.name == "H264" && h264PacketizationMode(c.fmtp) != h264PacketizationMode(publisherCodec.SDPFmtpLine) {
				continue
			}
			return true
		}
	}
	return false
}

// watcherCodecs returns the codecs to register in a watcher's PeerConnection: the
// publisher's codecs, plus a default codec for the kinds the stream doesn't have, so
// that pion can still answer (as inactive) a media section of that kind.
func watcherCodecs(codecs codecSet) codecSet {
	result := codecSet{}
	usedPayloadTypes := map[webrtc.PayloadType]bool{}
	for kind, c := range codecs {
		result[kind] = c
		usedPayloadTypes[c.PayloadType] = true
	}
	freePayloadType := func(preferred webrtc.PayloadType) webrtc.PayloadType {
		for pt := preferred; ; pt++ {
			if !usedPayloadTypes[pt] {
				return pt
			}
		}
	}
	if _, ok := result[webrtc.RTPCodecTypeAudio]; !ok {
		result[webrtc.RTPCodecTypeAudio] = webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: "minptime=10;useinbandfec=1"},
			PayloadType:        freePayloadType(111),
		}
	}
	if _, ok := result[webrtc.RTPCodecTypeVideo]; !ok {
		result[webrtc.RTPCodecTypeVideo] = webrtc.RTPCodecParameters{
			RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000},
			PayloadType:        freePayloadType(96),
		}
	}
	return result
}

func sameCodecs(a, b codecSet) bool {
	if len(a) != len(b) {
		return false
	}
	for kind, ca := range a {
		cb, ok := b[kind]
		if !ok {
			return false
		}
		if !strings.EqualFold(ca.MimeType, cb.MimeType) ||
			ca.ClockRate != cb.ClockRate ||
			ca.Channels != cb.Channels ||
			ca.SDPFmtpLine != cb.SDPFmtpLine {
			return false
		}
	}
	return true
}
