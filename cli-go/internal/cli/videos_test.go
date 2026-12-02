package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestVideosValidateUploadsFirstFrameAndSendsFields(t *testing.T) {
	f := newFakeServer(t)
	app := newApp(t, f, t.TempDir())
	login(t, app)

	framePath := filepath.Join(t.TempDir(), "first.png")
	if err := os.WriteFile(framePath, []byte("png-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}

	r := execute(t, app, "videos", "validate",
		"--prompt", "a gentle dolly zoom",
		"--model", "grok-imagine-video-1.5-lite",
		"--duration", "8",
		"--aspect-ratio", "16:9",
		"--resolution", "1080p",
		"--first-frame", framePath,
		"--max-credits", "300",
	)
	if r.code != ExitOK || r.out["ok"] != true {
		t.Fatalf("videos validate: exit %d, %v", r.code, r.out)
	}
	f.mu.Lock()
	raw := f.submissions["validate-video"]
	f.mu.Unlock()
	var sent map[string]any
	if err := json.Unmarshal([]byte(raw), &sent); err != nil {
		t.Fatalf("decode sent body %q: %v", raw, err)
	}
	if sent["prompt"] != "a gentle dolly zoom" || sent["model"] != "grok-imagine-video-1.5-lite" ||
		sent["duration_seconds"] != float64(8) || sent["aspect_ratio"] != "16:9" ||
		sent["resolution"] != "1080p" || sent["max_credits"] != float64(300) ||
		sent["first_frame_media_id"] == "" {
		t.Fatalf("unexpected validate payload: %v", sent)
	}
}

func TestVideosCreateWaitsAndDownloadsMP4(t *testing.T) {
	f := newFakeServer(t)
	f.artifactType = "video/mp4"
	app := newApp(t, f, t.TempDir())
	login(t, app)

	outDir := t.TempDir()
	r := execute(t, app, "videos", "create",
		"--prompt", "sunrise over mountains",
		"--duration", "5",
		"--resolution", "720p",
		"--idempotency-key", "video-cli-key-1",
		"--download", outDir,
	)
	if r.code != ExitOK || r.out["ok"] != true {
		t.Fatalf("videos create: exit %d, %v", r.code, r.out)
	}
	data := r.out["data"].(map[string]any)
	downloads := data["downloads"].([]any)
	if len(downloads) != 1 {
		t.Fatalf("expected 1 download, got %v", downloads)
	}
	dl := downloads[0].(map[string]any)
	savedPath := dl["path"].(string)
	if !strings.HasSuffix(savedPath, ".mp4") {
		t.Fatalf("expected .mp4 extension, got %q", savedPath)
	}
	if dl["content_type"] != "video/mp4" {
		t.Fatalf("expected video/mp4 content_type, got %v", dl["content_type"])
	}
	if _, err := os.Stat(savedPath); err != nil {
		t.Fatalf("downloaded file missing at %s: %v", savedPath, err)
	}
}

func TestVideosLocalValidationErrors(t *testing.T) {
	f := newFakeServer(t)
	app := newApp(t, f, t.TempDir())

	_, errOut, code := runText(t, app, "videos", "create", "--prompt", "x", "--duration", "0")
	if code != ExitInvalid || !strings.Contains(errOut, "--duration") {
		t.Fatalf("duration 0: exit %d, stderr %q", code, errOut)
	}

	_, errOut, code = runText(t, app, "videos", "create", "--prompt", "x", "--download", t.TempDir(), "--wait", "0")
	if code != ExitInvalid || !strings.Contains(errOut, "--download") {
		t.Fatalf("download with wait 0: exit %d, stderr %q", code, errOut)
	}

	_, errOut, code = runText(t, app, "videos", "validate", "--prompt", "x", "--first-frame", "./missing-frame.png")
	if code != ExitInvalid || !strings.Contains(errOut, "Reference file not found") {
		t.Fatalf("missing first frame: exit %d, stderr %q", code, errOut)
	}

	_, errOut, code = runText(t, app, "videos", "create", "--prompt", "x", "--max-credits", "-1")
	if code != ExitInvalid || !strings.Contains(errOut, "--max-credits") {
		t.Fatalf("negative max-credits: exit %d, stderr %q", code, errOut)
	}

	if ext := extensionForContentType("video/mp4; codecs=avc1"); ext != ".mp4" {
		t.Fatalf("extensionForContentType(video/mp4): got %q", ext)
	}
}

func TestCapabilitiesTextShowsVideoModels(t *testing.T) {
	f := newFakeServer(t)
	app := newApp(t, f, t.TempDir())
	login(t, app)

	out, errOut, code := runText(t, app, "capabilities")
	if code != ExitOK || errOut != "" {
		t.Fatalf("capabilities: exit %d, stderr %q", code, errOut)
	}
	for _, want := range []string{
		"default_video_model: grok-imagine-video-1.5-lite",
		"grok-imagine-video-1.5-lite  Grok Imagine Video 1.5 Lite  (default)",
		"durations: 5, 8, 10s (default 5s)",
		"resolutions: 480p, 720p, 1080p (default 720p)",
		"inputs: first_frame",
		"credits_per_second:",
		"muvloom videos validate",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("capabilities text lacks %q:\n%s", want, out)
		}
	}
}
