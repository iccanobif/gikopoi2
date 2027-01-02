package gateway

import (
	"context"
	"io"
	"log/slog"
	"net"
	"reflect"
	"testing"

	"github.com/pion/stun/v4"
)

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

// startFakeSTUNServer answers every binding request saying that the request came from
// mappedIP.
func startFakeSTUNServer(t *testing.T, mappedIP string) string {
	t.Helper()
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := conn.ReadFrom(buf)
			if err != nil {
				return
			}
			request := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
			if request.Decode() != nil || request.Type != stun.BindingRequest {
				continue
			}
			response := stun.MustBuild(
				stun.NewTransactionIDSetter(request.TransactionID),
				stun.BindingSuccess,
				&stun.XORMappedAddress{IP: net.ParseIP(mappedIP), Port: from.(*net.UDPAddr).Port},
				stun.Fingerprint,
			)
			_, _ = conn.WriteTo(response.Raw, from)
		}
	}()
	return conn.LocalAddr().String()
}

func TestResolvePublicIPsLiteralsAndHosts(t *testing.T) {
	ips, err := ResolvePublicIPs(context.Background(),
		[]string{"203.0.113.7", "localhost", "203.0.113.7"}, DefaultSTUNServer, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	// The STUN server isn't used when addresses are configured; duplicates are removed.
	if !reflect.DeepEqual(ips, []string{"203.0.113.7", "127.0.0.1"}) {
		t.Fatalf("got %v", ips)
	}
}

func TestResolvePublicIPsErrors(t *testing.T) {
	for _, entry := range []string{"2001:db8::1", "does-not-exist.invalid"} {
		if _, err := ResolvePublicIPs(context.Background(), []string{entry}, "", discardLogger()); err == nil {
			t.Errorf("%q: expected an error", entry)
		}
	}
}

func TestResolvePublicIPsWithSTUN(t *testing.T) {
	server := startFakeSTUNServer(t, "198.51.100.23")
	ips, err := ResolvePublicIPs(context.Background(), nil, server, discardLogger())
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ips, []string{"198.51.100.23"}) {
		t.Fatalf("got %v", ips)
	}
}

func TestResolvePublicIPsSTUNFailure(t *testing.T) {
	// Nothing answers on this port: discovery fails, and the gateway falls back to its
	// local addresses instead of refusing to start.
	conn, err := net.ListenPacket("udp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	silentServer := conn.LocalAddr().String()
	defer conn.Close()

	ips, err := ResolvePublicIPs(context.Background(), nil, silentServer, discardLogger())
	if err != nil || len(ips) != 0 {
		t.Fatalf("got %v, %v", ips, err)
	}
}

func TestResolvePublicIPsDisabled(t *testing.T) {
	ips, err := ResolvePublicIPs(context.Background(), nil, "", discardLogger())
	if err != nil || len(ips) != 0 {
		t.Fatalf("got %v, %v", ips, err)
	}
}
