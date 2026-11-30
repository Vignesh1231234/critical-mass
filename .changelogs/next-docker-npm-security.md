## Security

- Updated npm in the Docker image to fix six high-severity vulnerabilities in its bundled dependencies. Docker pull requests now scan the built image before merge.

- Prevented the release workflow from breaking its tag-listing pipe when a prerelease should not move the Docker latest tag.
