package gateway

import (
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const (
	rolePublish = "publish"
	roleWatch   = "watch"
)

// TokenClaims are the claims of the tokens issued by the backend: an HS256 JWT signed
// with the secret shared between the backend and the gateway.
type TokenClaims struct {
	Stream string `json:"stream"`
	Role   string `json:"role"`
	// Meta (publish tokens only, optional) is the stream's metadata: an opaque JSON
	// value the gateway stores and returns in GET /v1/admin/streams, so that a
	// restarted backend can rebuild its state.
	Meta json.RawMessage `json:"meta,omitempty"`
	// IssuedAtMs is when the backend issued the token, in milliseconds on the backend's
	// clock. Kicks carry a time on the same clock, so the gateway can reject the
	// tokens a kicked watcher still holds without comparing clocks (see
	// Server.isWatchTokenRevokedLocked).
	IssuedAtMs int64 `json:"iatMs,omitempty"`
	jwt.RegisteredClaims
}

// SignToken creates a token. The backend has its own implementation; this one is used
// by the tests.
func SignToken(secret, userID, streamKey, role string, ttl time.Duration) (string, error) {
	return SignTokenWithMeta(secret, userID, streamKey, role, ttl, nil)
}

// SignTokenWithMeta is SignToken with stream metadata (see TokenClaims.Meta).
func SignTokenWithMeta(secret, userID, streamKey, role string, ttl time.Duration, meta json.RawMessage) (string, error) {
	now := time.Now()
	claims := TokenClaims{
		Stream:     streamKey,
		Role:       role,
		Meta:       meta,
		IssuedAtMs: now.UnixMilli(),
		RegisteredClaims: jwt.RegisteredClaims{
			Subject:   userID,
			IssuedAt:  jwt.NewNumericDate(now),
			ExpiresAt: jwt.NewNumericDate(now.Add(ttl)),
		},
	}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
}

var (
	errMissingToken = errors.New("missing bearer token")
	errBadToken     = errors.New("invalid or expired token")
	errWrongToken   = errors.New("token not valid for this stream or role")
)

// verifyToken checks the request's bearer token. It returns the HTTP status to use
// when the token is not acceptable: 401 for missing, malformed, badly signed or
// expired tokens, 403 for valid tokens issued for another stream or role.
func (s *Server) verifyToken(r *http.Request, streamKey, role string) (*TokenClaims, int, error) {
	raw, ok := bearerToken(r)
	if !ok {
		return nil, http.StatusUnauthorized, errMissingToken
	}

	claims := &TokenClaims{}
	_, err := jwt.ParseWithClaims(raw, claims,
		func(*jwt.Token) (any, error) { return []byte(s.cfg.TokenSecret), nil },
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithExpirationRequired(),
		// The backend and the gateway may run on different machines whose clocks
		// are slightly off.
		jwt.WithLeeway(5*time.Second),
	)
	if err != nil || claims.Subject == "" {
		return nil, http.StatusUnauthorized, errBadToken
	}
	if claims.Stream != streamKey || claims.Role != role {
		return nil, http.StatusForbidden, errWrongToken
	}
	return claims, 0, nil
}

func bearerToken(r *http.Request) (string, bool) {
	header := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(header) <= len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(header[len(prefix):]), true
}
