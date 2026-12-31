"""OmniShip pipeline for Rowhound: Check -> Build -> Ship.

Pull requests and pushes to main run Check (ci.yml), on Linux only. A pushed v*
tag runs the Release workflow (release.yml): Check, then the package of each
platform on that platform's own runner, then a GitHub release with those
packages.

To release, set the version in packages/app/package.json, merge it, and push
the tag v<version>.

Run `omniship generate` after editing this file and commit the regenerated
files with it.
"""

import json
import shutil
import subprocess

from omniship import Pipeline
from omniship.plugins.bun import BunToolchain
from omniship.plugins.github import (
    GitHubActions,
    GitHubContainer,
    GitHubPullRequest,
    GitHubPush,
    GitHubPushedTag,
    GitHubRelease,
    GitHubRunner,
    GitHubWorkflow,
)

github = GitHubActions(
    default_runner=GitHubRunner.UBUNTU_LATEST,
    check=GitHubWorkflow(
        file="ci.yml",
        name="CI",
        triggers=[GitHubPush(branches=["main"]), GitHubPullRequest()],
    ),
    # Only called by release.yml.
    build=GitHubWorkflow(file="package.yml", name="Package", triggers=[]),
    ship=GitHubWorkflow(
        file="release.yml",
        name="Release",
        triggers=[GitHubPush(tags=["v*"])],
    ),
)
pipeline = Pipeline(targets=[github])

BUN = BunToolchain(version="1.5.0")

# Test servers for driver-postgres. The credentials exist only in these containers.
PG_LOGIN = "rowhound:rowhound_test_password"
PG_ENV = {
    "POSTGRES_USER": "rowhound",
    "POSTGRES_PASSWORD": "rowhound_test_password",
    "POSTGRES_DB": "rowhound_test",
}
SERVICES = {
    "postgres": GitHubContainer(
        image="postgres:17",
        env=PG_ENV,
        ports=["5432:5432"],
        options=(
            "--health-cmd pg_isready --health-interval 5s "
            "--health-timeout 5s --health-retries 10"
        ),
    ),
    "pgbouncer": GitHubContainer(
        image="edoburu/pgbouncer:v1.23.1-p0",
        env={
            "DB_HOST": "postgres",
            "DB_PORT": "5432",
            "DB_USER": "rowhound",
            "DB_PASSWORD": "rowhound_test_password",
            "DB_NAME": "rowhound_test",
            "POOL_MODE": "transaction",
            "AUTH_TYPE": "scram-sha-256",
        },
        ports=["6432:5432"],
    ),
}

# An SSH server that forwards ports, which ready-made images turn off. Only it knows the
# name db.internal, which leads to the runner's PostgreSQL, so a test that connects to
# that name went through the tunnel.
START_BASTION = """
set -euo pipefail
docker build -t rowhound-bastion - <<'DOCKERFILE'
FROM alpine:3.22
RUN apk add --no-cache openssh && adduser -D tunnel \\
 && echo "tunnel:tunnel_test_password" | chpasswd && ssh-keygen -A
CMD ["/usr/sbin/sshd", "-D", "-e", "-o", "AllowTcpForwarding=yes"]
DOCKERFILE
docker run -d --name bastion --add-host db.internal:host-gateway -p 2222:22 rowhound-bastion
for _ in $(seq 1 20); do
  ssh-keyscan -p 2222 127.0.0.1 2>/dev/null | grep -q ssh- && exit 0
  sleep 1
done
docker logs bastion
exit 1
"""

# PostgreSQL with TLS and client certificates, which a service container cannot
# start with: its certificates have to exist first.
START_TLS_POSTGRES = """
set -euo pipefail
mkdir -p /tmp/pg-tls
cd /tmp/pg-tls
openssl req -new -x509 -days 1 -nodes -out ca.crt -keyout ca.key -subj "/CN=RowhoundTestCA"
openssl req -new -nodes -out server.csr -keyout server.key -subj "/CN=localhost"
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days 1 \
  -extfile <(printf "subjectAltName=DNS:localhost,IP:127.0.0.1")
openssl req -new -nodes -out client.csr -keyout client.key -subj "/CN=rowhound"
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt -days 1
chmod 600 server.key client.key
# PostgreSQL runs as user 999 in the container and must own its key.
sudo chown 999:999 server.key
docker run -d --name postgres-tls \
  -e POSTGRES_USER -e POSTGRES_PASSWORD -e POSTGRES_DB \
  -v /tmp/pg-tls:/certs:ro -p 5433:5432 postgres:17 \
  -c ssl=on -c ssl_cert_file=/certs/server.crt -c ssl_key_file=/certs/server.key \
  -c ssl_ca_file=/certs/ca.crt
for _ in $(seq 1 20); do
  docker exec postgres-tls pg_isready -U rowhound && exit 0
  sleep 1
done
docker logs postgres-tls
exit 1
"""

# The backup tests run pg_dump, which has to be as new as the server. The runner has an older one.
INSTALL_PG_DUMP = """
set -euo pipefail
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y
sudo apt-get install -y postgresql-client-17
"""
PG_URLS = {
    "ROWHOUND_PG_URL": f"postgres://{PG_LOGIN}@127.0.0.1:5432/rowhound_test",
    "ROWHOUND_PG_TLS_URL": (
        f"postgres://{PG_LOGIN}@127.0.0.1:5433/rowhound_test?sslmode=verify-full"
        "&sslrootcert=/tmp/pg-tls/ca.crt&sslcert=/tmp/pg-tls/client.crt"
        "&sslkey=/tmp/pg-tls/client.key"
    ),
    "ROWHOUND_PGBOUNCER_URL": f"postgres://{PG_LOGIN}@127.0.0.1:6432/rowhound_test",
    "ROWHOUND_SSH_URL": "ssh://tunnel:tunnel_test_password@127.0.0.1:2222",
}


def run(ctx, *arguments, env=None):
    """Run a command in the repository and stream its output."""
    process_env = {**ctx.env, **(env or {})}
    executable = shutil.which(arguments[0], path=process_env.get("PATH")) or arguments[0]
    process = subprocess.Popen(
        [executable, *arguments[1:]],
        cwd=ctx.workspace,
        env=process_env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    for line in process.stdout:
        ctx.log.output(line.rstrip("\r\n"))
    if process.wait() != 0:
        ctx.fail(f"{arguments[0]} {arguments[1]} failed")


@pipeline.check
def check(stage):
    @stage.task(requires=[BUN], execution=github.job(services=SERVICES))
    def linux_test(ctx):
        run(ctx, "bash", "-c", START_TLS_POSTGRES, env=PG_ENV)
        run(ctx, "bash", "-c", START_BASTION)
        run(ctx, "bash", "-c", INSTALL_PG_DUMP)
        run(ctx, "bun", "install", "--frozen-lockfile")
        for package in ("driver-api", "driver-duckdb", "driver-sqlite", "driver-zova", "sql-syntax"):
            run(ctx, "bun", "run", "--cwd", f"packages/{package}", "test")
        run(ctx, "bun", "run", "--cwd", "packages/driver-postgres", "test", env=PG_URLS)


@pipeline.build
def build(stage):
    @stage.task(
        requires=[BUN],
        execution=github.job(
            runners=[
                GitHubRunner.MACOS_LATEST,
                GitHubRunner.UBUNTU_LATEST,
                GitHubRunner.WINDOWS_LATEST,
            ],
            # OmniShip prints in the Windows console's encoding otherwise, and
            # fails on characters such as Vite's check mark.
            env={"PYTHONUTF8": "1"},
        ),
    )
    def package(ctx):
        """Build the package of the runner's platform with scripts/package.ts."""
        manifest = ctx.workspace / "packages/app/package.json"
        version = json.loads(manifest.read_text(encoding="utf-8"))["version"]
        tag = ctx.env.get("OMNISHIP_REF_NAME")
        if ctx.env.get("OMNISHIP_REF_TYPE") == "tag" and tag != f"v{version}":
            ctx.fail(f"The tag is {tag}, but packages/app/package.json has version {version}")
        run(ctx, "bun", "install", "--frozen-lockfile")
        run(ctx, "bun", "run", "package")
        packages = sorted((ctx.workspace / "dist").glob("Rowhound-*"))
        if len(packages) != 1:
            ctx.fail(f"Expected one package, got {[package.name for package in packages]}")
        ctx.artifacts.add(packages[0])


@pipeline.ship
def ship(stage):
    # Every package is attached. GitHub writes the notes from the merged pull requests.
    stage.task(
        GitHubRelease(
            repository="octacity-org/rowhound", tag=GitHubPushedTag(), prerelease="auto"
        ),
        execution=github.job(timeout_minutes=10),
    )
