package gateway

import (
	"errors"
	"strings"
	"testing"

	"github.com/pion/webrtc/v4"
)

func sdpLines(lines ...string) string {
	return strings.Join(append([]string{
		"v=0",
		"o=- 1 2 IN IP4 127.0.0.1",
		"s=-",
		"t=0 0",
	}, lines...), "\r\n") + "\r\n"
}

var safariLikeOffer = sdpLines(
	"m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
	"c=IN IP4 0.0.0.0",
	"a=sendrecv",
	"a=rtpmap:111 OPUS/48000/2",
	"a=fmtp:111 minptime=10;useinbandfec=1",
	"a=rtpmap:0 PCMU/8000",
	"m=video 9 UDP/TLS/RTP/SAVPF 98 96 100 102",
	"c=IN IP4 0.0.0.0",
	"a=sendonly",
	"a=rtpmap:98 VP9/90000",
	"a=rtpmap:96 H264/90000",
	"a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=0;profile-level-id=42e01f",
	"a=rtpmap:100 H264/90000",
	"a=fmtp:100 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
	"a=rtpmap:102 VP8/90000",
)

func TestSelectPublisherCodecs(t *testing.T) {
	codecs, err := selectPublisherCodecs(safariLikeOffer)
	if err != nil {
		t.Fatal(err)
	}
	audio := codecs[webrtc.RTPCodecTypeAudio]
	if audio.MimeType != "audio/opus" || audio.PayloadType != 111 || audio.Channels != 2 {
		t.Errorf("unexpected audio codec %+v", audio)
	}
	// VP9 is not supported, and H.264 with packetization-mode=1 is preferred.
	video := codecs[webrtc.RTPCodecTypeVideo]
	if video.MimeType != "video/H264" || video.PayloadType != 100 {
		t.Errorf("unexpected video codec %+v", video)
	}
}

func TestSelectPublisherCodecsIgnoresRecvOnly(t *testing.T) {
	codecs, err := selectPublisherCodecs(sdpLines(
		"m=audio 9 UDP/TLS/RTP/SAVPF 111",
		"a=recvonly",
		"a=rtpmap:111 opus/48000/2",
		"m=video 9 UDP/TLS/RTP/SAVPF 96",
		"a=sendrecv",
		"a=rtpmap:96 VP8/90000",
	))
	if err != nil {
		t.Fatal(err)
	}
	if len(codecs) != 1 || codecs[webrtc.RTPCodecTypeVideo].MimeType != "video/VP8" {
		t.Errorf("unexpected codecs %+v", codecs)
	}
}

func TestSelectPublisherCodecsUnsupported(t *testing.T) {
	_, err := selectPublisherCodecs(sdpLines(
		"m=video 9 UDP/TLS/RTP/SAVPF 98",
		"a=sendonly",
		"a=rtpmap:98 VP9/90000",
	))
	if !errors.Is(err, errNoCommonCodec) {
		t.Fatalf("got %v, want errNoCommonCodec", err)
	}
}

func TestCheckWatcherOffer(t *testing.T) {
	publisherCodecs, err := selectPublisherCodecs(safariLikeOffer)
	if err != nil {
		t.Fatal(err)
	}

	canDecodeH264 := sdpLines(
		"m=audio 9 UDP/TLS/RTP/SAVPF 109",
		"a=recvonly",
		"a=rtpmap:109 opus/48000/2",
		"m=video 9 UDP/TLS/RTP/SAVPF 120 126",
		"a=recvonly",
		"a=rtpmap:120 VP8/90000",
		"a=rtpmap:126 H264/90000",
		"a=fmtp:126 profile-level-id=42e01f;level-asymmetry-allowed=1;packetization-mode=1",
	)
	if err := checkWatcherOffer(canDecodeH264, publisherCodecs); err != nil {
		t.Errorf("unexpected error %v", err)
	}

	onlyVP8 := sdpLines(
		"m=audio 9 UDP/TLS/RTP/SAVPF 109",
		"a=recvonly",
		"a=rtpmap:109 opus/48000/2",
		"m=video 9 UDP/TLS/RTP/SAVPF 120",
		"a=recvonly",
		"a=rtpmap:120 VP8/90000",
	)
	if err := checkWatcherOffer(onlyVP8, publisherCodecs); !errors.Is(err, errNoCommonCodec) {
		t.Errorf("got %v, want errNoCommonCodec", err)
	}
}
