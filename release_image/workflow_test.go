package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"gopkg.in/yaml.v3"
)

func TestReleaseVersionCheck(t *testing.T) {
	// Run the actual PR validation against two releases that independently
	// chose the same image version but updated different packages.
	var workflow struct {
		Jobs map[string]struct {
			Steps []struct{ Name, Run string }
		}
	}
	data, err := os.ReadFile("../.github/workflows/pull_request.yml")
	require.NoError(t, err)
	require.NoError(t, yaml.Unmarshal(data, &workflow))
	var script string
	for _, step := range workflow.Jobs["docker"].Steps {
		if step.Name == "Validate release version files" {
			script = step.Run
		}
	}
	require.NotEmpty(t, script)

	dir := t.TempDir()
	t.Setenv("GIT_CONFIG_GLOBAL", os.DevNull)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		output, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", output)
	}
	write := func(file, version string) {
		t.Helper()
		require.NoError(t, os.WriteFile(filepath.Join(dir, "release_image", file), []byte(version+"\n"), 0600))
	}
	validate := func(base, head, merge string) ([]byte, error) {
		cmd := exec.Command("bash", "-e", "-c", script)
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "BASE="+base, "HEAD="+head, "GITHUB_SHA="+merge)
		return cmd.CombinedOutput()
	}

	git("init", "-b", "main")
	git("config", "user.name", "Release Test")
	git("config", "user.email", "release@example.invalid")
	require.NoError(t, os.Mkdir(filepath.Join(dir, "release_image"), 0700))
	write(DOCKER_VERSION_FILE, "v0.3.15")
	write(TSENT_VERSION_FILE, "v0.3.11")
	write(AUTO_SCHEMA_VERSION_FILE, "0.0.43")
	git("add", "release_image")
	git("commit", "-m", "initial")
	git("checkout", "-b", "second")
	write(DOCKER_VERSION_FILE, "v0.3.16")
	write(AUTO_SCHEMA_VERSION_FILE, "0.0.44")
	git("commit", "-am", "second release")
	git("checkout", "main")
	write(DOCKER_VERSION_FILE, "v0.3.16")
	write(TSENT_VERSION_FILE, "v0.3.12")
	git("commit", "-am", "first release")
	git("merge", "--no-ff", "second", "-m", "test merge")

	out, err := validate("HEAD^1", "HEAD^2", "HEAD")
	require.Error(t, err)
	require.Contains(t, string(out), "docker_version.txt must change")

	write(DOCKER_VERSION_FILE, "v0.3.17")
	git("commit", "-am", "choose a fresh version")
	out, err = validate("HEAD~2", "HEAD", "HEAD")
	require.NoError(t, err, "%s", out)
}
