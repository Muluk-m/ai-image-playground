package cli

import (
	"flag"
	"fmt"
	"io"
	"sort"
	"strings"
)

// helpRequest is returned by parse when the command line asks for the command's help.
type helpRequest struct{ flags *flag.FlagSet }

func (*helpRequest) Error() string { return "help requested" }

// help prints a help page on stdout. Help is text in both output modes: it is read, not parsed.
func (a *App) help(text string) int {
	if _, err := io.WriteString(a.Out, text); err != nil {
		fmt.Fprintf(a.Err, "muvloom: could not write output: %v\n", err)
		return ExitInternal
	}
	return ExitOK
}

// commandFlagsHelp lists the flags every command accepts; mainHelp adds --version, which
// only stands alone.
const commandFlagsHelp = `GLOBAL FLAGS
  --json          Print one JSON object instead of text (for scripts and agents)
  -h, --help      Show help for a command
`

const globalFlagsHelp = commandFlagsHelp + "  -v, --version   Print the CLI version (on its own)\n"

func mainHelp() string {
	var b strings.Builder
	b.WriteString("muvloom: generate images and videos with Muvloom (幕芽) from the command line\n\n")
	b.WriteString("USAGE\n  muvloom <command> [flags]\n")
	width := 0
	for _, section := range commandList {
		for _, cmd := range section.commands {
			width = max(width, len(cmd.name))
		}
	}
	for _, section := range commandList {
		fmt.Fprintf(&b, "\n%s\n", section.section)
		for _, cmd := range section.commands {
			fmt.Fprintf(&b, "  %-*s  %s\n", width, cmd.name, cmd.summary)
		}
	}
	b.WriteString("\n" + globalFlagsHelp)
	b.WriteString(`
ENVIRONMENT
  MUVLOOM_API_URL             Service for the first sign-in; later runs use the stored connection
  MUVLOOM_NO_BROWSER=1        Print the approval link instead of opening a browser (SSH, containers)
  MUVLOOM_CONFIG_DIR          Where the connection is kept; a directory set here is its own login, in files, never the keychain
  MUVLOOM_CREDENTIALS_STORE   "file" stores in the config directory; "keychain" forces the system keychain even in sandboxed hosts

EXIT CODES
  0 success   2 invalid command or request   3 sign-in needed   4 rejected, or the job failed
  5 not enough credits or quota used up   6 temporary, retry   7 CLI too old   1 unexpected

Run "muvloom <command> --help" for a command's flags and examples.
`)
	return b.String()
}

func subcommandNames(subs []command) string {
	names := make([]string, len(subs))
	for i, cmd := range subs {
		names[i] = strings.Fields(cmd.name)[1]
	}
	return strings.Join(names, ", ")
}

func groupHelp(name string, subs []command) string {
	var b strings.Builder
	fmt.Fprintf(&b, "USAGE\n  muvloom %s <command> [flags]\n\nCOMMANDS\n", name)
	width := 0
	for _, cmd := range subs {
		width = max(width, len(cmd.name))
	}
	for _, cmd := range subs {
		fmt.Fprintf(&b, "  %-*s  %s\n", width, cmd.name, cmd.summary)
	}
	fmt.Fprintf(&b, "\nRun \"muvloom %s <command> --help\" for a command's flags.\n", name)
	return b.String()
}

// placeholders name the value each flag takes in help; a flag not listed takes VALUE.
var placeholders = map[string]string{
	"prompt": "TEXT", "prompt-file": "FILE", "model": "ID", "aspect-ratio": "RATIO",
	"image-size": "SIZE", "quality": "LEVEL", "ref": "FILE|MEDIA_ID", "max-credits": "N",
	"duration": "SECONDS", "resolution": "RES", "first-frame": "FILE|MEDIA_ID", "last-frame": "FILE|MEDIA_ID",
	"output-format": "gif|svg", "frames": "N", "frame-duration-ms": "MS", "frame-size": "WxH",
	"idempotency-key": "KEY", "wait": "SECONDS", "download": "DIR", "limit": "N", "cursor": "ID",
	"timeout": "SECONDS", "output": "DIR", "artifacts download:output": "PATH", "media download:output": "PATH", "origin": "URL", "host": "auto|claude-code|codex|workbuddy|cursor|windsurf|cline|openclaw|generic", "scope": "user|project", "auto": "on|off",
}

// flagOrder puts the flags a command cannot do without first; the rest follow alphabetically.
var flagOrder = map[string]int{"prompt": -2, "prompt-file": -1}

var examples = map[string][]string{
	"auth login": {
		"muvloom auth login",
		"MUVLOOM_NO_BROWSER=1 muvloom auth login --no-wait   # print the link, approve elsewhere",
	},
	"images create": {
		`muvloom images create --prompt "a cat sticker, white background" --download ./out`,
		`muvloom images create --prompt "the same bottle on a beach" --ref ./bottle.png --aspect-ratio 1:1 --download ./out`,
		`muvloom images create --model gpt-image-2.6-flare --output-format gif --frames 8 --prompt "a cat waving, looping" --download ./out`,
	},
	"images validate": {
		`muvloom images validate --prompt "a poster" --image-size 4K`,
	},
	"videos create": {
		`muvloom videos create --prompt "a cat walking along a sunny windowsill" --duration 5 --aspect-ratio 16:9 --resolution 720p --download ./out`,
		`muvloom videos create --prompt "slow cinematic camera push-in" --first-frame ./frame.png --duration 5 --download ./out`,
	},
	"videos validate": {
		`muvloom videos validate --prompt "a sunset timelapse" --duration 8 --resolution 1080p`,
	},
	"jobs wait":          {"muvloom jobs wait JOB_ID --timeout 300"},
	"jobs list":          {"muvloom jobs list --idempotency-key KEY   # find a job whose submit response was lost"},
	"artifacts download": {"muvloom artifacts download ARTIFACT_ID --output ./out/cat"},
	"setup":              {"muvloom setup --origin https://muvloom.online", "muvloom setup --origin https://muvloom.online --timeout 15", "MUVLOOM_NO_BROWSER=1 muvloom setup --origin https://muvloom.online --no-wait"},
	"skill install":      {"muvloom skill install --host auto", "muvloom skill install --host workbuddy", "muvloom skill install --host claude-code", "muvloom skill install --host cursor", "muvloom skill install --host codex --scope project", "muvloom skill install --host generic --output ./skill-pack", "muvloom skill install --dir ~/.my-agent/skills"},
	"skill show":         {"muvloom skill show"},
	"update self":        {"muvloom update self", "muvloom update self --check", "muvloom update self --auto off"},
	"update skill":       {"muvloom update skill", "muvloom update skill --check", "muvloom update skill --auto off"},
}

// notes add what a command's flags alone do not say.
var notes = map[string]string{
	"images create": "Models, sizes, output formats and their limits: muvloom capabilities.\n" +
		"A GIF or SVG takes no --ref, --aspect-ratio, --image-size or --quality.",
	"images validate": "Same flags as images create. Creates nothing and charges nothing.",
	"videos create":   "Video models, durations, resolutions, aspect ratios and frame limits: muvloom capabilities.",
	"videos validate": "Same flags as videos create. Creates nothing and charges nothing.",
	"auth login": "Opens the approval page in the system default browser and waits. Run it again after a timeout: it resumes the same sign-in. In a remote or cloud host with no browser control, set MUVLOOM_NO_BROWSER=1 and use --no-wait, then give the user verification_uri_complete to open in their default browser.\n" +
		"Do not launch a specific browser such as Chrome.",
	"setup":         "Installs the Skill (--host auto by default; pass --host none to skip), connects your Muvloom account (opening the system default browser if needed), reads live capabilities, and runs a zero-cost `images validate` smoke check.",
	"skill install": "auto detects the calling agent host or existing host directories. claude-code, codex, workbuddy, cursor, windsurf, cline, and openclaw write to that host's skill directory. generic writes ./muvloom (or --output) for you to upload to any other host. --dir installs into any host's skills directory and records it, so skill status and CLI upgrades keep that copy current. There is no --host doubao.",
	"skill show":    "prints SKILL.md and its references as one text, for a host that cannot install a Skill: have the agent read it at the start of a session.",
}

func commandHelp(cmd command, fs *flag.FlagSet) string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s\n\nUSAGE\n  muvloom %s", cmd.summary, cmd.name)
	if cmd.args != "" {
		b.WriteString(" " + cmd.args)
	}
	b.WriteString("\n")
	var lines [][2]string
	width := 0
	if fs != nil {
		var flags []*flag.Flag
		fs.VisitAll(func(f *flag.Flag) { flags = append(flags, f) })
		sort.SliceStable(flags, func(i, j int) bool {
			if flagOrder[flags[i].Name] != flagOrder[flags[j].Name] {
				return flagOrder[flags[i].Name] < flagOrder[flags[j].Name]
			}
			return flags[i].Name < flags[j].Name
		})
		for _, f := range flags {
			left := "--" + f.Name
			if boolean, ok := f.Value.(interface{ IsBoolFlag() bool }); !ok || !boolean.IsBoolFlag() {
				placeholder := placeholders[cmd.name+":"+f.Name]
				if placeholder == "" {
					placeholder = placeholders[f.Name]
				}
				if placeholder == "" {
					placeholder = "VALUE"
				}
				left += " " + placeholder
			}
			usage := f.Usage
			if def := f.DefValue; def != "" && def != "0" && def != "false" && def != "-1" && !strings.Contains(usage, "default") {
				usage += " (default " + def + ")"
			}
			lines = append(lines, [2]string{left, usage})
			width = max(width, len(left))
		}
	}
	if len(lines) > 0 {
		b.WriteString("\nFLAGS\n")
		for _, line := range lines {
			fmt.Fprintf(&b, "  %-*s  %s\n", width, line[0], line[1])
		}
	}
	if note := notes[cmd.name]; note != "" {
		b.WriteString("\n" + note + "\n")
	}
	if list := examples[cmd.name]; len(list) > 0 {
		b.WriteString("\nEXAMPLES\n")
		for _, example := range list {
			b.WriteString("  " + example + "\n")
		}
	}
	b.WriteString("\n" + commandFlagsHelp)
	return b.String()
}
