package main

import (
	"bytes"
	"flag"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path"
	"slices"
	"strings"
	"sync"

	"github.com/lolopinto/ent/internal/codegen"
	"github.com/lolopinto/ent/internal/file"
	"github.com/lolopinto/ent/internal/syncerr"
	"github.com/lolopinto/ent/internal/util"
)

// current node gets latest tag...
const CURRENT_NODE_VERSION = 24
const REPO = "ghcr.io/lolopinto/ent"

const UPDATE_LATEST = true

var NODE_VERSIONS = []int{
	22,
	24,
}

const DOCKER_VERSION_FILE = "docker_version.txt"
const AUTO_SCHEMA_VERSION_FILE = "auto_schema_version.txt"
const TSENT_VERSION_FILE = "tsent_version.txt"

// TODO release notes

var SUFFIXES = []string{
	"dev",
	"slim",
}

// you can change platforms here to test locally
var PLATFORMS = []string{
	"linux/amd64",
	"linux/arm64",
}

type releaseVersions struct {
	DockerTag         string
	TsentVersion      string
	AutoSchemaVersion string
}

func readVersionFile(fileName string) (string, error) {
	data, err := os.ReadFile(util.GetAbsolutePath(fileName))
	if err != nil {
		return "", fmt.Errorf("error reading %s: %w", fileName, err)
	}

	version := strings.TrimSpace(string(data))
	if version == "" {
		return "", fmt.Errorf("%s is empty", fileName)
	}
	return version, nil
}

func loadReleaseVersions() (releaseVersions, error) {
	dockerTag, err := readVersionFile(DOCKER_VERSION_FILE)
	if err != nil {
		return releaseVersions{}, err
	}
	tsentVersion, err := readVersionFile(TSENT_VERSION_FILE)
	if err != nil {
		return releaseVersions{}, err
	}
	autoSchemaVersion, err := readVersionFile(AUTO_SCHEMA_VERSION_FILE)
	if err != nil {
		return releaseVersions{}, err
	}

	return releaseVersions{
		DockerTag:         dockerTag,
		TsentVersion:      tsentVersion,
		AutoSchemaVersion: autoSchemaVersion,
	}, nil
}

func do(version int, versions releaseVersions, push, refreshRuntimes bool) error {
	var wg sync.WaitGroup
	wg.Add(len(SUFFIXES))
	var serr syncerr.Error

	for j := range SUFFIXES {
		go func(j int) {
			suffix := SUFFIXES[j]
			err := run(dockerfileData{
				NodeVersion:       version,
				DockerTag:         versions.DockerTag,
				Suffix:            suffix,
				TsentVersion:      versions.TsentVersion,
				AutoSchemaVersion: versions.AutoSchemaVersion,
			}, push, refreshRuntimes, &wg)
			serr.Append(err)
		}(j)
	}
	wg.Wait()

	return serr.Err()
}

func main() {
	push := flag.Bool("push", false, "build and push Docker images")
	refreshRuntimes := flag.Bool("refresh-runtimes", false, "bypass the final image stage cache to refresh runtime packages")
	flag.Parse()

	versions, err := loadReleaseVersions()
	if err != nil {
		log.Fatal(err)
	}

	// do node versions sequentially
	for i := range NODE_VERSIONS {
		v := NODE_VERSIONS[i]
		if err := do(v, versions, *push, *refreshRuntimes); err != nil {
			log.Fatal(fmt.Sprintf(`error creating version %d`, v), err)
		}
	}
}

type dockerfileData struct {
	NodeVersion       int
	DockerTag         string
	Suffix            string
	TsentVersion      string
	AutoSchemaVersion string
}

func (d *dockerfileData) Development() bool {
	return d.Suffix == "dev"
}

func createDockerfile(path string, d dockerfileData) error {
	if !slices.Contains(NODE_VERSIONS, d.NodeVersion) {
		return fmt.Errorf("unsupported Node.js major version %d", d.NodeVersion)
	}
	cfg, err := codegen.NewConfig("src/schema", "")
	if err != nil {
		return err
	}
	return file.Write((&file.TemplatedBasedFileWriter{
		Config:            cfg,
		Data:              &d,
		AbsPathToTemplate: util.GetAbsolutePath("../ts/Dockerfile.tmpl"),
		TemplateName:      "Dockerfile.tmpl",
		PathToFile:        path,
	}))
}

// prepareBuildContext includes every local file referenced by the Dockerfile.
func prepareBuildContext(dir string, d dockerfileData) error {
	if err := createDockerfile(path.Join(dir, "Dockerfile"), d); err != nil {
		return err
	}
	files := []string{"check-node-version.sh", "install-bun.sh"}
	if d.Development() {
		if err := os.MkdirAll(path.Join(dir, "swc-tools"), 0755); err != nil {
			return err
		}
		files = append(files, "swc-tools/package.json", "swc-tools/package-lock.json")
	}
	for _, name := range files {
		contents, err := os.ReadFile(util.GetAbsolutePath("../ts/" + name))
		if err != nil {
			return err
		}
		if err := os.WriteFile(path.Join(dir, name), contents, 0644); err != nil {
			return err
		}
	}
	return nil
}

func getTags(d dockerfileData) []string {
	ret := []string{
		fmt.Sprintf("%s:%s-nodejs-%d-%s", REPO, d.DockerTag, d.NodeVersion, d.Suffix),
	}
	// current node development gets latest since it should have full ish
	if d.NodeVersion == CURRENT_NODE_VERSION && UPDATE_LATEST && d.Development() {
		ret = append(ret, fmt.Sprintf("%s:latest", REPO))
	}
	return ret
}

func getCommandArgs(d dockerfileData, builder string, refreshRuntimes bool) []string {
	cacheTag := fmt.Sprintf("%s:cache-nodejs%d", REPO, d.NodeVersion)
	tags := getTags(d)
	ret := []string{
		"buildx",
		"build",
		"--builder",
		builder,
		"--platform",
		strings.Join(PLATFORMS, ","),
		"--cache-from",
		fmt.Sprintf("type=registry,ref=%s", cacheTag),
		"--cache-to",
		fmt.Sprintf("type=registry,mode=max,ref=%s", cacheTag),
		"--sbom=true",
		"--push",
	}

	if refreshRuntimes {
		ret = append(ret, "--no-cache-filter", "final-image")
	}

	for _, tag := range tags {
		ret = append(ret, "--tag")
		ret = append(ret, tag)
	}

	ret = append(ret, ".")
	return ret
}

func run(d dockerfileData, push, refreshRuntimes bool, wg *sync.WaitGroup) error {
	defer wg.Done()
	dir := fmt.Sprintf("node_%d_%s", d.NodeVersion, d.Suffix)
	info, err := os.Stat(dir)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("path %s exists and is not a directory: %w", dir, err)
		}
	} else if os.IsNotExist(err) {
		// only create if directory doesn't exist
		err := os.Mkdir(dir, os.ModePerm)
		if err != nil {
			return fmt.Errorf("error creating directory: %w", err)
		}
	} else {
		return fmt.Errorf("unexpected error: %w", err)
	}

	defer os.RemoveAll(dir)
	dockerfile := path.Join(dir, "Dockerfile")

	err = prepareBuildContext(dir, d)

	if err != nil {
		return fmt.Errorf("error preparing Docker build context: %w", err)
	}

	if !push {
		fmt.Printf(
			"dry-run: rendered %s; would run docker %s\n",
			dockerfile,
			strings.Join(getCommandArgs(d, "<builder>", refreshRuntimes), " "),
		)
		return nil
	}

	// create new builder to user here
	var out bytes.Buffer
	buildCommand := exec.Command("docker", "buildx", "create", "--use")
	buildCommand.Stderr = os.Stderr
	buildCommand.Stdout = &out
	if err := buildCommand.Run(); err != nil {
		return fmt.Errorf("error creating builder: %w", err)
	}
	builder := strings.TrimSpace(out.String())

	defer func() {
		// remove builder
		cleanupCmd := exec.Command("docker", "buildx", "rm", builder)
		cleanupCmd.Stdout = os.Stdout
		cleanupCmd.Stderr = os.Stderr
		err = cleanupCmd.Run()
		if err != nil {
			log.Println(err, "error cleaning up docker builder instance")
		}
	}()

	// build image
	cmd := exec.Command("docker", getCommandArgs(d, builder, refreshRuntimes)...)
	cmd.Dir = dir
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	err = cmd.Run()
	if err != nil {
		return fmt.Errorf("error building docker image %d-%s: %w", d.NodeVersion, d.Suffix, err)
	}

	return nil
}
