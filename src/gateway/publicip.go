package gateway

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"time"

	"github.com/pion/stun/v4"
)

// DefaultSTUNServer is asked for the gateway's public IP when none is configured.
const DefaultSTUNServer = "stun.l.google.com:19302"

// ResolvePublicIPs turns the configured public addresses into the IPv4 addresses
// advertised in the ICE candidates.
//
// Each entry can be an IPv4 address or a domain name, which is resolved now (only once:
// if the server's IP changes, the gateway must be restarted). A domain must resolve to the
// server itself, not to a proxy or CDN in front of it.
//
// When no entries are configured, the public IP is asked to stunServer, unless it's
// empty. If that fails too, it returns no addresses, and the gateway advertises its local
// addresses: that works only if the server's network interface has the public IP (for
// example with Docker's host networking).
func ResolvePublicIPs(ctx context.Context, entries []string, stunServer string, logger *slog.Logger) ([]string, error) {
	if len(entries) > 0 {
		return resolveEntries(ctx, entries, logger)
	}
	if stunServer == "" {
		logger.Info("no public IP configured and STUN discovery disabled: advertising the local addresses")
		return nil, nil
	}
	ip, err := DiscoverPublicIP(ctx, stunServer)
	if err != nil {
		logger.Warn("can't discover the public IP with STUN: advertising the local addresses, "+
			"which works only if this machine's network interface has the public IP",
			"stunServer", stunServer, "error", err)
		return nil, nil
	}
	logger.Info("discovered public IP with STUN", "stunServer", stunServer, "ip", ip)
	return []string{ip}, nil
}

func resolveEntries(ctx context.Context, entries []string, logger *slog.Logger) ([]string, error) {
	result := []string{}
	seen := map[string]bool{}
	add := func(ip string) {
		if !seen[ip] {
			seen[ip] = true
			result = append(result, ip)
		}
	}
	for _, entry := range entries {
		if ip := net.ParseIP(entry); ip != nil {
			if ip.To4() == nil {
				return nil, fmt.Errorf("public IP %q: only IPv4 is supported", entry)
			}
			add(ip.To4().String())
			continue
		}
		lookupCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
		ips, err := net.DefaultResolver.LookupIP(lookupCtx, "ip4", entry)
		cancel()
		if err != nil {
			return nil, fmt.Errorf("resolving public host %q: %w", entry, err)
		}
		if len(ips) == 0 {
			return nil, fmt.Errorf("resolving public host %q: no IPv4 address", entry)
		}
		resolved := []string{}
		for _, ip := range ips {
			add(ip.String())
			resolved = append(resolved, ip.String())
		}
		logger.Info("resolved public host", "host", entry, "ips", resolved)
	}
	return result, nil
}

// DiscoverPublicIP asks a STUN server which IPv4 address it sees this machine's UDP
// packets come from.
func DiscoverPublicIP(ctx context.Context, stunServer string) (string, error) {
	const attempts = 3
	const attemptTimeout = 2 * time.Second

	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		ip, err := stunRequest(ctx, stunServer, attemptTimeout)
		if err == nil {
			return ip, nil
		}
		lastErr = err
	}
	return "", lastErr
}

func stunRequest(ctx context.Context, stunServer string, timeout time.Duration) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "udp4", stunServer)
	if err != nil {
		return "", err
	}
	defer conn.Close()
	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	request := stun.MustBuild(stun.TransactionID, stun.BindingRequest)
	if _, err := conn.Write(request.Raw); err != nil {
		return "", err
	}

	buf := make([]byte, 1500)
	for {
		n, err := conn.Read(buf)
		if err != nil {
			return "", err
		}
		response := &stun.Message{Raw: append([]byte(nil), buf[:n]...)}
		if err := response.Decode(); err != nil {
			continue // not a STUN message
		}
		if response.TransactionID != request.TransactionID {
			continue // a late answer to an earlier attempt
		}
		if response.Type != stun.BindingSuccess {
			return "", fmt.Errorf("STUN server answered %s", response.Type)
		}
		var xorAddr stun.XORMappedAddress
		if err := xorAddr.GetFrom(response); err == nil {
			return checkIPv4(xorAddr.IP)
		}
		var addr stun.MappedAddress
		if err := addr.GetFrom(response); err == nil {
			return checkIPv4(addr.IP)
		}
		return "", errors.New("STUN response without a mapped address")
	}
}

func checkIPv4(ip net.IP) (string, error) {
	if ip.To4() == nil {
		return "", fmt.Errorf("STUN server returned a non-IPv4 address %s", ip)
	}
	return ip.To4().String(), nil
}
