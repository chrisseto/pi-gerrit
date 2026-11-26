package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func usage() {
	fmt.Fprintf(os.Stderr, `gerrit-sshsig — forwardAuth service that verifies signed Gerrit REST requests

Usage: gerrit-sshsig --gerrit-url <url> [--listen <addr>] [--user-header <h>] [--namespace <ns>] [--max-skew <d>] [--key-ttl <d>] [--max-body <bytes>]

Required flags:
  --gerrit-url string   internal URL of the Gerrit server (e.g. http://127.0.0.1:8080), no trailing slash

Flags (all optional):
`)
	flag.PrintDefaults()
	os.Exit(2)
}

func main() {
	listen := flag.String("listen", "127.0.0.1:8099", "address to listen on")
	gerritURL := flag.String("gerrit-url", "", "internal URL of the Gerrit server (e.g. http://127.0.0.1:8080), no trailing slash")
	userHeader := flag.String("user-header", "X-Remote-User", "header used to set the trusted username")
	namespace := flag.String("namespace", "gerrit-sshsig", "SSHSIG namespace used for verification")
	maxSkew := flag.Duration("max-skew", 60*time.Second, "maximum allowed absolute difference between request time and now")
	keyTTL := flag.Duration("key-ttl", 60*time.Second, "TTL for cached Gerrit SSH key lookups")
	maxBody := flag.Int64("max-body", 10485760, "maximum request body size accepted")
	flag.Usage = usage
	flag.Parse()

	if *gerritURL == "" {
		fmt.Fprintln(os.Stderr, "error: --gerrit-url is required")
		usage()
	}

	log := slog.New(slog.NewTextHandler(os.Stderr, nil))

	// gerrit-sshsig — the forwardAuth verifier (PLAN.md §2, Part A).
	authKeys := &GerritKeys{
		BaseURL:    *gerritURL,
		UserHeader: *userHeader,
		TTL:        *keyTTL,
	}
	guard := &ReplayGuard{MaxSkew: *maxSkew}
	authHandler := NewAuthHandler(AuthConfig{
		Namespace:  *namespace,
		UserHeader: *userHeader,
		MaxBody:    *maxBody,
	}, authKeys, guard, log)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})
	mux.Handle("/auth", authHandler)

	srv := &http.Server{
		Addr:              *listen,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		sigc := make(chan os.Signal, 2)
		signal.Notify(sigc, syscall.SIGINT, syscall.SIGTERM)
		<-sigc
		log.Info("shutting down")
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
	}()

	log.Info("listening", "addr", *listen)
	if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		log.Error("server error", "err", err)
		os.Exit(1)
	}
}
