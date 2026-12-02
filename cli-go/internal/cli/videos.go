package cli

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/Muluk-m/ai-image-playground/cli-go/internal/client"
)

type videoFlags struct {
	prompt, promptFile, model, aspectRatio, resolution string
	firstFrame, lastFrame                              string
	refs                                               stringList
	duration, maxCredits                               int
}

func bindVideoFlags(fs *flag.FlagSet) *videoFlags {
	f := &videoFlags{}
	fs.StringVar(&f.prompt, "prompt", "", "What to generate")
	fs.StringVar(&f.promptFile, "prompt-file", "", "Read the prompt from a UTF-8 file (long or multi-line prompts)")
	fs.StringVar(&f.model, "model", "", "Video model id from `muvloom capabilities`; omitted: the default video model")
	fs.IntVar(&f.duration, "duration", 0, "Video duration in seconds supported by the model; omitted: model default")
	fs.StringVar(&f.aspectRatio, "aspect-ratio", "", "Aspect ratio the model lists, e.g. 16:9, 9:16, 1:1")
	fs.StringVar(&f.resolution, "resolution", "", "Resolution the model lists, e.g. 480p, 720p, 1080p")
	fs.StringVar(&f.firstFrame, "first-frame", "", "First frame image: a local .png/.jpg/.webp (uploaded for you) or a media_id")
	fs.StringVar(&f.lastFrame, "last-frame", "", "Last frame image: a local .png/.jpg/.webp (uploaded for you) or a media_id")
	fs.Var(&f.refs, "ref", "Reference image: a local .png/.jpg/.webp (uploaded for you) or a media_id; repeatable")
	fs.IntVar(&f.maxCredits, "max-credits", -1, "Refuse to create the job if it would cost more than N credits")
	return f
}

func validateLocalMediaArg(flagName, ref string) error {
	info, err := os.Stat(ref)
	if err == nil {
		if info.IsDir() {
			return fail("INVALID_REQUEST", "%s expects a file, not a directory: %s", flagName, ref)
		}
		return nil
	}
	if looksLikeLocalPath(ref) {
		if errors.Is(err, os.ErrNotExist) {
			return fail("INVALID_REQUEST", "Reference file not found: %s", ref)
		}
		return fail("INVALID_REQUEST", "Cannot access reference file %s: %v", ref, err)
	}
	return nil
}

func (a *App) resolveMediaArg(ctx context.Context, c *client.HTTPClient, flagName, ref string) (string, error) {
	info, err := os.Stat(ref)
	if err == nil {
		if info.IsDir() {
			return "", fail("INVALID_REQUEST", "%s expects a file, not a directory: %s", flagName, ref)
		}
		uploaded, err := a.uploadMedia(ctx, c, ref)
		if err != nil {
			return "", err
		}
		return uploaded.MediaID, nil
	}
	if looksLikeLocalPath(ref) {
		if errors.Is(err, os.ErrNotExist) {
			return "", fail("INVALID_REQUEST", "Reference file not found: %s", ref)
		}
		return "", fail("INVALID_REQUEST", "Cannot access reference file %s: %v", ref, err)
	}
	return ref, nil
}

func (f *videoFlags) validateLocal(durationSet, maxCreditsSet bool) (string, error) {
	if f.prompt != "" && f.promptFile != "" {
		return "", fail("USAGE", "use either --prompt or --prompt-file, not both")
	}
	prompt := f.prompt
	if f.promptFile != "" {
		data, err := os.ReadFile(f.promptFile)
		if err != nil {
			return "", fail("INVALID_REQUEST", "Cannot read --prompt-file: %v", err)
		}
		prompt = string(data)
	}
	if strings.TrimSpace(prompt) == "" {
		return "", fail("USAGE", "--prompt or --prompt-file is required")
	}
	if durationSet && f.duration <= 0 {
		return "", fail("USAGE", "--duration must be a positive number of seconds")
	}
	if maxCreditsSet && f.maxCredits < 0 {
		return "", fail("USAGE", "--max-credits must be 0 or a positive number")
	}
	if f.firstFrame != "" {
		if err := validateLocalMediaArg("--first-frame", f.firstFrame); err != nil {
			return "", err
		}
	}
	if f.lastFrame != "" {
		if err := validateLocalMediaArg("--last-frame", f.lastFrame); err != nil {
			return "", err
		}
	}
	for _, ref := range f.refs {
		if err := validateLocalMediaArg("--ref", ref); err != nil {
			return "", err
		}
	}
	return prompt, nil
}

func (f *videoFlags) body(ctx context.Context, a *App, c *client.HTTPClient, prompt string) (map[string]any, error) {
	body := map[string]any{"prompt": prompt}
	for key, value := range map[string]string{
		"model":        f.model,
		"aspect_ratio": f.aspectRatio,
		"resolution":   f.resolution,
	} {
		if value != "" {
			body[key] = value
		}
	}
	if f.duration > 0 {
		body["duration_seconds"] = f.duration
	}
	if f.maxCredits >= 0 {
		body["max_credits"] = f.maxCredits
	}
	if f.firstFrame != "" {
		id, err := a.resolveMediaArg(ctx, c, "--first-frame", f.firstFrame)
		if err != nil {
			return nil, err
		}
		body["first_frame_media_id"] = id
	}
	if f.lastFrame != "" {
		id, err := a.resolveMediaArg(ctx, c, "--last-frame", f.lastFrame)
		if err != nil {
			return nil, err
		}
		body["last_frame_media_id"] = id
	}
	if len(f.refs) > 0 {
		ids := make([]string, 0, len(f.refs))
		for _, ref := range f.refs {
			id, err := a.resolveMediaArg(ctx, c, "--ref", ref)
			if err != nil {
				return nil, err
			}
			ids = append(ids, id)
		}
		body["reference_media_ids"] = ids
	}
	return body, nil
}

func cmdVideosValidate(ctx context.Context, a *App, args []string) (any, error) {
	fs := newFlags("videos validate")
	flags := bindVideoFlags(fs)
	if _, err := parse(fs, args, 0); err != nil {
		return nil, err
	}
	durationSet, maxCreditsSet := false, false
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "duration":
			durationSet = true
		case "max-credits":
			maxCreditsSet = true
		}
	})
	prompt, err := flags.validateLocal(durationSet, maxCreditsSet)
	if err != nil {
		return nil, err
	}
	c, err := a.apiClient(ctx)
	if err != nil {
		return nil, err
	}
	body, err := flags.body(ctx, a, c, prompt)
	if err != nil {
		return nil, err
	}
	var data json.RawMessage
	if err := retryReadonly(ctx, func() error {
		return c.Do(ctx, http.MethodPost, "/v1/video-jobs/validate", body, &data)
	}); err != nil {
		return nil, err
	}
	return data, nil
}

func cmdVideosCreate(ctx context.Context, a *App, args []string) (any, error) {
	fs := newFlags("videos create")
	flags := bindVideoFlags(fs)
	key := fs.String("idempotency-key", "", "Key that makes retrying the same request safe (8-64 of A-Z a-z 0-9 _ . : -); omitted: generated")
	wait := fs.Int("wait", 0, "Wait up to SECONDS (max 3600) for the job to finish; 0 returns once submitted (defaults to 600 when --download is set)")
	downloadDir := fs.String("download", "", "Wait for completion and save the results into DIR")
	if _, err := parse(fs, args, 0); err != nil {
		return nil, err
	}
	waitSet, durationSet, maxCreditsSet := false, false, false
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "wait":
			waitSet = true
		case "duration":
			durationSet = true
		case "max-credits":
			maxCreditsSet = true
		}
	})
	if waitSet && *wait < 0 {
		return nil, fail("USAGE", "--wait must be 0 or a positive number of seconds")
	}
	if *downloadDir != "" {
		if !waitSet {
			*wait = 600
		} else if *wait <= 0 {
			return nil, fail("USAGE", "--download requires waiting for completion; omit --wait or pass --wait > 0")
		}
	}
	if *key != "" && !idempotencyKeyPattern.MatchString(*key) {
		return nil, fail("USAGE", "--idempotency-key must be 8-64 characters of letters, digits, _ . : -")
	}
	prompt, err := flags.validateLocal(durationSet, maxCreditsSet)
	if err != nil {
		return nil, err
	}
	c, err := a.apiClient(ctx)
	if err != nil {
		return nil, err
	}
	body, err := flags.body(ctx, a, c, prompt)
	if err != nil {
		return nil, err
	}
	if *key == "" {
		if *key, err = newIdempotencyKey(); err != nil {
			return nil, err
		}
	}
	body["idempotency_key"] = *key
	record := submission{IdempotencyKey: *key, Request: body, CreatedAt: time.Now()}
	a.saveSubmission(record)

	var result createResult
	for attempt := 0; ; attempt++ {
		err = c.Do(ctx, http.MethodPost, "/v1/video-jobs", body, &result)
		if err == nil || attempt == 2 || exitByCode[asFailure(err).Code] != ExitTemporary {
			break
		}
		a.progress("Submit failed (%s); retrying with the same idempotency key", asFailure(err).Code)
		if sleepErr := a.Sleep(ctx, time.Duration(attempt+1)*2*time.Second); sleepErr != nil {
			return nil, sleepErr
		}
	}
	if err != nil {
		if failure := asFailure(err); exitByCode[failure.Code] == ExitTemporary {
			failure.Details = map[string]string{"idempotency_key": *key}
			return nil, failure
		}
		return nil, err
	}
	result.IdempotencyKey = *key
	record.JobID = result.Job.JobID
	a.saveSubmission(record)
	if *wait <= 0 {
		return result, nil
	}
	final, timedOut, err := a.waitJob(ctx, c, result.Job.JobID, seconds(*wait, 0, 3600))
	if err != nil {
		return nil, keepJob(err, *key, result.Job.JobID, nil, "")
	}
	result.Job, result.WaitTimedOut = final, timedOut
	if err := jobOutcome(final, result); err != nil {
		return nil, keepJob(err, *key, final.JobID, nil, "")
	}
	if *downloadDir != "" && final.Status == "succeeded" {
		for _, artifact := range final.Artifacts {
			saved, err := a.downloadTo(ctx, c, "/v1/artifacts/"+url.PathEscape(artifact.ArtifactID)+"/download",
				filepath.Join(*downloadDir, artifact.ArtifactID))
			if err != nil {
				return nil, keepJob(err, *key, final.JobID, result.Downloads, artifact.ArtifactID)
			}
			result.Downloads = append(result.Downloads, saved)
		}
	}
	return result, nil
}
