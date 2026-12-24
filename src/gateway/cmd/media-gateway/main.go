// Command media-gateway runs the gikopoi media gateway. It's configured with
// environment variables, see docs/setup-media-gateway.md.
package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/iccanobif/gikopoi2/gateway"
)

func main() {
	logger := slog.New(slog.NewTextHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	// MEDIA_GATEWAY_PUBLIC_IP can contain IPs or domain names. If it's not set, the
	// public IP is asked to a STUN server (MEDIA_GATEWAY_STUN_SERVER, "none" to disable).
	stunServer := gateway.DefaultSTUNServer
	if value, ok := os.LookupEnv("MEDIA_GATEWAY_STUN_SERVER"); ok {
		stunServer = strings.TrimSpace(value)
		if strings.EqualFold(stunServer, "none") {
			stunServer = ""
		}
	}
	publicIPs, err := gateway.ResolvePublicIPs(context.Background(),
		envList("MEDIA_GATEWAY_PUBLIC_IP"), stunServer, logger)
	if err != nil {
		logger.Error("can't determine the public IP", "error", err)
		os.Exit(1)
	}

	cfg := gateway.Config{
		UDPPort:        envInt(logger, "MEDIA_GATEWAY_UDP_PORT", 10000),
		TCPPort:        envInt(logger, "MEDIA_GATEWAY_TCP_PORT", 0),
		PublicIPs:      publicIPs,
		TokenSecret:    os.Getenv("MEDIA_GATEWAY_SECRET"),
		AdminSecret:    os.Getenv("MEDIA_GATEWAY_ADMIN_SECRET"),
		WebhookURL:     os.Getenv("MEDIA_GATEWAY_WEBHOOK_URL"),
		AllowedOrigins: envList("MEDIA_GATEWAY_ALLOWED_ORIGINS"),
		Logger:         logger,
	}
	httpAddr := os.Getenv("MEDIA_GATEWAY_HTTP_ADDR")
	if httpAddr == "" {
		httpAddr = ":8080"
	}

	server, err := gateway.New(cfg)
	if err != nil {
		logger.Error("can't start the media gateway", "error", err)
		os.Exit(1)
	}

	httpServer := &http.Server{
		Addr:              httpAddr,
		Handler:           server.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		logger.Info("listening", "addr", httpAddr)
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("HTTP server failed", "error", err)
			os.Exit(1)
		}
	}()

	<-ctx.Done()
	logger.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
	_ = server.Close()
}

func envInt(logger *slog.Logger, name string, defaultValue int) int {
	value := os.Getenv(name)
	if value == "" {
		return defaultValue
	}
	n, err := strconv.Atoi(value)
	if err != nil {
		logger.Error("invalid integer", "variable", name, "value", value)
		os.Exit(1)
	}
	return n
}

func envList(name string) []string {
	result := []string{}
	for _, item := range strings.Split(os.Getenv(name), ",") {
		if item = strings.TrimSpace(item); item != "" {
			result = append(result, item)
		}
	}
	return result
}
