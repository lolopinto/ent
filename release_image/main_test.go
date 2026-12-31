package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

func plannedImages(t *testing.T, versions releaseVersions) []dockerfileData {
	t.Helper()
	var mu sync.Mutex
	var images []dockerfileData
	if err := release(versions, func(d dockerfileData) error {
		mu.Lock()
		defer mu.Unlock()
		images = append(images, d)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return images
}

func TestReleaseBuildsOneToolsImageOutsideNodeMatrix(t *testing.T) {
	versions := releaseVersions{DockerTag: "v1.2.3", TsentVersion: "v0.4.0", AutoSchemaVersion: "0.0.44"}
	images := plannedImages(t, versions)
	if len(images) != 1+len(NODE_VERSIONS)*len(SUFFIXES) || images[0].Suffix != "tools" {
		t.Fatalf("expected tools first and the full Node matrix, got %+v", images)
	}
	tools := images[0]
	if got := getTags(tools); !slices.Equal(got, []string{REPO + ":v1.2.3-tools"}) {
		t.Fatalf("unexpected tools tags: %v", got)
	}
	args := getCommandArgs(tools, "builder", true)
	command := strings.Join(args, " ")
	for _, want := range []string{"--target tools", "--platform linux/amd64,linux/arm64", "--sbom=true",
		"--tag " + REPO + ":v1.2.3-tools", "--push", "ref=" + REPO + ":cache-tools"} {
		if !strings.Contains(command, want) {
			t.Errorf("missing %q in %v", want, args)
		}
	}
	if slices.Contains(args, "--no-cache-filter") || strings.Contains(command, "nodejs") {
		t.Fatalf("tools should not use Node cache options: %v", args)
	}
	for _, image := range images[1:] {
		if image.Suffix == "tools" || slices.Contains(getCommandArgs(image, "builder", false), "--target") {
			t.Errorf("expected default runtime target: %+v", image)
		}
	}
}

func TestToolsStage(t *testing.T) {
	versions := releaseVersions{DockerTag: "v1.2.3", TsentVersion: "v0.4.0", AutoSchemaVersion: "0.0.44"}
	tools := plannedImages(t, versions)[0]
	dir := t.TempDir()
	if err := prepareBuildContext(dir, tools); err != nil {
		t.Fatal(err)
	}
	rendered := readTestFile(t, filepath.Join(dir, "Dockerfile"))
	if !strings.Contains(rendered, "ARG GOLANG_VERSION="+versions.TsentVersion) ||
		!strings.Contains(rendered, "ARG AUTO_SCHEMA_VERSION="+versions.AutoSchemaVersion) {
		t.Fatal("tools must use the same pinned CLI and Python package as the runtime images")
	}
	stage := func(dockerfile string) string {
		_, rest, ok := strings.Cut(dockerfile, "FROM scratch AS tools\n")
		if !ok {
			t.Fatal("missing scratch tools stage")
		}
		body, _, ok := strings.Cut(rest, "\nFROM ")
		if !ok {
			t.Fatal("tools must not replace the default runtime stage")
		}
		return body
	}
	body := stage(rendered)
	if body != stage(readTestFile(t, "../ts/Dockerfile")) ||
		strings.Count(body, "COPY ") != 2 ||
		!strings.Contains(body, "COPY --from=tools-cli /root/go/bin/tsent /root/go/bin/tsent") ||
		!strings.Contains(body, "COPY --from=python-image /opt/venv /opt/venv") {
		t.Fatalf("unexpected tools stage:\n%s", body)
	}
}

func TestLegacyCLIPinsCanStillReleaseNodeImages(t *testing.T) {
	images := plannedImages(t, releaseVersions{TsentVersion: "v0.3.12"})
	if len(images) != len(NODE_VERSIONS)*len(SUFFIXES) {
		t.Fatalf("got %d images for the legacy CLI", len(images))
	}
	for _, d := range images {
		if d.Suffix == "tools" {
			t.Fatal("legacy CLI requires on-disk templates")
		}
	}
}

func TestToolsFailureStopsReleaseBeforeRuntimeTags(t *testing.T) {
	want := errors.New("CLI requires the module cache")
	err := release(releaseVersions{TsentVersion: "v0.4.0"}, func(d dockerfileData) error {
		if d.Suffix != "tools" {
			t.Errorf("unexpected runtime build after tools failed: %s", d.Suffix)
		}
		return want
	})
	if !errors.Is(err, want) {
		t.Fatalf("expected tools failure, got %v", err)
	}
}

func TestDockerfileEnablesSQLiteForBothArchitectures(t *testing.T) {
	for _, suffix := range SUFFIXES {
		t.Run(suffix, func(t *testing.T) {
			output := filepath.Join(t.TempDir(), "Dockerfile")
			err := createDockerfile(output, dockerfileData{
				NodeVersion: 24, DockerTag: "v1.2.3", Suffix: suffix,
				TsentVersion: "v0.3.10", AutoSchemaVersion: "0.0.41",
			})
			if err != nil {
				t.Fatal(err)
			}
			data, err := os.ReadFile(output)
			if err != nil {
				t.Fatal(err)
			}
			// go-sqlite3 becomes a runtime-error stub when cross-compilation
			// silently disables CGO. Each supported target needs its C compiler.
			for _, required := range []string{"CGO_ENABLED=1", "CC=x86_64-linux-gnu-gcc", "CC=aarch64-linux-gnu-gcc"} {
				if !strings.Contains(string(data), required) {
					t.Errorf("generated %s Dockerfile is missing %q", suffix, required)
				}
			}
		})
	}
}

func TestGetCommandArgsPushesOnce(t *testing.T) {
	args := getCommandArgs(dockerfileData{
		NodeVersion:  24,
		DockerTag:    "v1.2.3",
		Suffix:       "dev",
		TsentVersion: "v0.0.1",
	}, "builder", false)

	pushCount := 0
	for _, arg := range args {
		if arg == "--push" {
			pushCount++
		}
	}
	if !slices.Contains(args, "--sbom=true") {
		t.Fatalf("published images must include an SBOM: %v", args)
	}
	if pushCount != 1 {
		t.Fatalf("expected one --push arg, got %d in %v", pushCount, args)
	}

	if !slices.Contains(args, "ghcr.io/lolopinto/ent:v1.2.3-nodejs-24-dev") {
		t.Fatalf("missing versioned dev tag in %v", args)
	}
	if !slices.Contains(args, "ghcr.io/lolopinto/ent:latest") {
		t.Fatalf("missing latest tag for current node dev image in %v", args)
	}
}

func TestPrereleaseDoesNotMoveLatest(t *testing.T) {
	for _, tag := range []string{"v0.4.0-alpha.1", "v0.4.0-beta.1", "v0.4.0-rc.1", "invalid"} {
		t.Run(tag, func(t *testing.T) {
			images := plannedImages(t, releaseVersions{DockerTag: tag, TsentVersion: "v0.4.0-alpha.1"})
			for _, image := range images {
				tags := getTags(image)
				if len(tags) != 1 || !strings.HasPrefix(tags[0], REPO+":"+tag+"-") {
					t.Errorf("expected only a versioned tag, got %v", tags)
				}
			}
		})
	}
}

func TestPrepareBuildContext(t *testing.T) {
	for _, version := range NODE_VERSIONS {
		for _, suffix := range SUFFIXES {
			t.Run(fmt.Sprintf("node%d/%s", version, suffix), func(t *testing.T) {
				dir := t.TempDir()
				d := dockerfileData{NodeVersion: version, Suffix: suffix, DockerTag: "v0.4.0-alpha.1", TsentVersion: "v0.4.0-alpha.1", AutoSchemaVersion: "0.0.45"}
				if err := prepareBuildContext(dir, d); err != nil {
					t.Fatal(err)
				}
				dockerfile := readTestFile(t, filepath.Join(dir, "Dockerfile"))
				for _, want := range []string{
					fmt.Sprintf("ARG NODE_VERSION=%d", version),
					"COPY check-node-version.sh /usr/local/bin/check-node-version.sh",
					"COPY install-bun.sh /usr/local/bin/install-bun.sh",
					`sh /usr/local/bin/install-bun.sh "$BUN_VERSION" "$TARGETARCH"`,
					"yarn@1.22.22",
					`sh /usr/local/bin/check-node-version.sh "$NODE_VERSION" "$NODE_MIN_VERSION"`,
				} {
					if !strings.Contains(dockerfile, want) {
						t.Errorf("generated Dockerfile missing %q", want)
					}
				}
				files := []string{"check-node-version.sh", "install-bun.sh"}
				if strings.Contains(dockerfile, "swc-tools") || strings.Contains(dockerfile, "/opt/ent-swc") {
					t.Fatal("the pinned CLI never invokes the standalone SWC compiler")
				}
				for _, oldTool := range []string{"ts-node@", "tsconfig-paths@", "@swc-node/register@", "typescript@5."} {
					if strings.Contains(dockerfile, oldTool) {
						t.Errorf("unexpected legacy dependency %s", oldTool)
					}
				}
				for _, tool := range []string{"typescript@7.1.2", "@biomejs/biome@", "prettier@"} {
					if strings.Contains(dockerfile, tool) != (suffix == "dev") {
						t.Errorf("expected %s only in development images", tool)
					}
				}
				for _, name := range files {
					if readTestFile(t, filepath.Join(dir, name)) != readTestFile(t, filepath.Join("../ts", name)) {
						t.Errorf("build context must contain the shared %s", name)
					}
				}
			})
		}
	}
}

func readTestFile(t *testing.T, name string) string {
	t.Helper()
	data, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestDockerfileRejectsUnsupportedNodeBeforeWriting(t *testing.T) {
	output := filepath.Join(t.TempDir(), "Dockerfile")
	if err := createDockerfile(output, dockerfileData{NodeVersion: 20}); err == nil {
		t.Fatal("expected unsupported Node version to fail")
	}
	if _, err := os.Stat(output); !os.IsNotExist(err) {
		t.Fatalf("unsupported runtime unexpectedly wrote Dockerfile: %v", err)
	}
}

func TestRuntimeCacheRefreshIsExplicit(t *testing.T) {
	d := dockerfileData{NodeVersion: 24, Suffix: "slim"}
	if args := getCommandArgs(d, "builder", false); slices.Contains(args, "--no-cache-filter") {
		t.Fatalf("normal build should reuse cache: %v", args)
	}
	args := getCommandArgs(d, "builder", true)
	index := slices.Index(args, "--no-cache-filter")
	if index < 0 || index+1 >= len(args) || args[index+1] != "final-image" {
		t.Fatalf("runtime refresh must bypass final-image cache: %v", args)
	}
}
