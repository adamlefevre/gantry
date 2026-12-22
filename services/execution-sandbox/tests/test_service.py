"""Offline tests for the execution sandbox API (service.py), against a fake modal package."""
import service
from conftest import FakeSandbox


def create(client, auth, **body):
    return client.post("/session/create", json=body, headers=auth)


# ── Deploy settings ──────────────────────────────────────────────


def test_endpoint_outlives_the_longest_exec():
    # Modal's default function timeout is 300 s, which would cut off 600 s setup and test runs.
    assert service.app.function_kwargs["timeout"] > 900  # ExecRequest.timeout_seconds allows up to 900


def test_endpoint_url_label_matches_the_worker_config():
    assert service.api.modal_options["label"] == "sandbox-service"


def test_endpoint_takes_concurrent_requests():
    assert service.api.modal_options["max_inputs"] > 1


# ── Auth ─────────────────────────────────────────────────────────


def test_image_preinstalls_httpfs_for_the_pinned_duckdb():
    # Tests run with the network locked, so the extension has to be in the image.
    commands = service.sandbox_image.commands
    assert f"duckdb=={service.DUCKDB_VERSION}" in commands[0]
    assert "INSTALL httpfs" in commands[1]


def test_rejects_missing_token(client):
    assert client.post("/session/create", json={}).status_code == 401


def test_rejects_wrong_token(client):
    res = client.post("/exec", json={"command": "true", "sandbox_id": "sb-1"}, headers={"Authorization": "Bearer nope"})
    assert res.status_code == 401
    assert FakeSandbox.created == []


# ── /session/create ──────────────────────────────────────────────


def test_creates_an_empty_workspace_without_a_repo(client, auth):
    res = create(client, auth)
    assert res.status_code == 200
    assert res.json() == {"sandbox_id": "sb-1", "repo_url": None, "ref": "HEAD", "commit": None}
    sb = FakeSandbox.created[0]
    assert sb.create_kwargs["timeout"] == service.SANDBOX_TIMEOUT_SECONDS
    assert "app" not in sb.create_kwargs


def test_clones_the_repo_and_returns_the_commit(client, auth):
    FakeSandbox.responses = {("git", "rev-parse", "HEAD"): (0, "abc123\n", "")}
    res = create(client, auth, repo_url="https://github.com/adamlefevre/gantry-lakehouse", ref="main")
    assert res.status_code == 200
    assert res.json()["commit"] == "abc123"
    argvs = [c["argv"] for c in FakeSandbox.created[0].calls]
    assert ("git", "-C", "/workspace", "fetch", "-q", "--depth", "1", "origin", "main") in argvs


def test_rejects_non_https_repo_urls(client, auth):
    for url in ["git@github.com:a/b.git", "file:///etc", "https://github.com/a/b; rm -rf /"]:
        assert create(client, auth, repo_url=url).status_code == 422
    assert FakeSandbox.created == []


def test_rejects_repos_not_on_github(client, auth):
    for url in ["https://gitlab.com/a/b", "https://github.com.evil.example/a/b", "https://github.com/a/b/c"]:
        assert create(client, auth, repo_url=url).status_code == 422
    assert FakeSandbox.created == []


def test_rejects_full_ref_names_like_pull_request_heads(client, auth):
    for ref in ["refs/pull/1/head", "REFS/heads/main", "main/../../x"]:
        assert create(client, auth, repo_url="https://github.com/a/b", ref=ref).status_code == 422
    assert FakeSandbox.created == []


def test_rejects_a_ref_that_looks_like_a_git_option(client, auth):
    res = create(client, auth, repo_url="https://github.com/a/b", ref="--upload-pack=evil")
    assert res.status_code == 422


def test_terminates_the_sandbox_when_checkout_fails(client, auth):
    FakeSandbox.responses = {("git", "-C", "/workspace", "fetch"): (128, "", "fatal: couldn't find remote ref")}
    res = create(client, auth, repo_url="https://github.com/a/b", ref="nope")
    assert res.status_code == 422
    assert "Checkout failed" in res.json()["detail"]
    assert FakeSandbox.created[0].terminated


# ── Outbound network ─────────────────────────────────────────────


def test_sandbox_starts_with_only_github_and_package_registries_reachable(client, auth):
    client.post("/session/create", json={}, headers=auth)
    policy = FakeSandbox.created[0].create_kwargs["outbound_policy"]
    allow, last = policy.routes
    assert (allow.kind, allow.blocked) == ("tls", False)
    assert set(allow.domains) == set(service.SETUP_DOMAINS)
    assert "github.com" in allow.domains
    # Everything else is blocked, and the catch-all comes last as Modal requires.
    assert (last.kind, last.blocked) == ("any", True)
    assert not policy.allow_tls_decryption


def test_sandbox_is_not_created_with_block_network(client, auth):
    # Modal can't change the policy of a sandbox created with block_network=True.
    client.post("/session/create", json={}, headers=auth)
    assert "block_network" not in FakeSandbox.created[0].create_kwargs


def test_lock_network_blocks_all_outbound_traffic(client, auth):
    client.post("/session/create", json={}, headers=auth)
    res = client.post("/session/lock-network", json={"sandbox_id": "sb-1"}, headers=auth)
    assert res.status_code == 200
    assert res.json() == {"status": "locked"}
    (policy,) = FakeSandbox.created[0].policy_updates
    assert [(r.kind, r.blocked) for r in policy.routes] == [("any", True)]


def test_lock_network_needs_the_token(client, auth):
    client.post("/session/create", json={}, headers=auth)
    res = client.post("/session/lock-network", json={"sandbox_id": "sb-1"})
    assert res.status_code == 401
    assert FakeSandbox.created[0].policy_updates == []


def test_lock_network_needs_a_sandbox_id(client, auth):
    res = client.post("/session/lock-network", json={}, headers=auth)
    assert res.status_code == 400


def test_lock_network_reports_failure_so_the_run_stops(client, auth):
    client.post("/session/create", json={}, headers=auth)
    FakeSandbox.created[0].fail_policy_update = RuntimeError("rate limited")
    res = client.post("/session/lock-network", json={"sandbox_id": "sb-1"}, headers=auth)
    assert res.status_code == 502
    assert "rate limited" in res.json()["detail"]


# ── /exec, /file/*, /session/terminate ───────────────────────────


def test_exec_needs_a_sandbox_id(client, auth):
    assert client.post("/exec", json={"command": "ls"}, headers=auth).status_code == 400


def test_exec_runs_the_command_in_bash_with_its_timeout(client, auth):
    create(client, auth)
    FakeSandbox.responses = {("bash", "-c"): (3, "out", "err")}
    res = client.post("/exec", json={"command": "npm test", "timeout_seconds": 600, "sandbox_id": "sb-1"}, headers=auth)
    assert res.json() == {"sandbox_id": "sb-1", "exit_code": 3, "stdout": "out", "stderr": "err"}
    call = FakeSandbox.created[0].calls[-1]
    assert call["argv"] == ("bash", "-c", "npm test")
    assert call["timeout"] == 600


def test_exec_rejects_timeouts_over_the_limit(client, auth):
    create(client, auth)
    res = client.post("/exec", json={"command": "x", "timeout_seconds": 901, "sandbox_id": "sb-1"}, headers=auth)
    assert res.status_code == 422


def test_file_write_passes_the_path_as_argv_and_content_over_stdin(client, auth):
    create(client, auth)
    path = "src/$(whoami).py"
    res = client.post("/file/write", json={"path": path, "content": "x = 1\n", "sandbox_id": "sb-1"}, headers=auth)
    assert res.status_code == 200
    sb = FakeSandbox.created[0]
    assert sb.calls[-1]["argv"][-1] == path
    assert sb.processes[-1].stdin.written == ["x = 1\n"]


def test_file_read_returns_404_for_a_missing_file(client, auth):
    create(client, auth)
    FakeSandbox.responses = {("head",): (1, b"", b"head: cannot open '.gantry.yml'")}
    res = client.post("/file/read", json={"path": ".gantry.yml", "sandbox_id": "sb-1"}, headers=auth)
    assert res.status_code == 404


def test_file_read_caps_the_size_and_says_so(client, auth):
    create(client, auth)
    FakeSandbox.responses = {("head",): (0, b"a" * (service.MAX_READ_BYTES + 1), b"")}
    res = client.post("/file/read", json={"path": "big.txt", "sandbox_id": "sb-1"}, headers=auth)
    body = res.json()
    assert body["truncated"] is True
    assert len(body["content"]) == service.MAX_READ_BYTES


def test_file_read_replaces_invalid_utf8(client, auth):
    create(client, auth)
    FakeSandbox.responses = {("head",): (0, b"ok \xff", b"")}
    res = client.post("/file/read", json={"path": "bin", "sandbox_id": "sb-1"}, headers=auth)
    assert res.json()["content"] == "ok �"


def test_terminate(client, auth):
    create(client, auth)
    res = client.post("/session/terminate", json={"sandbox_id": "sb-1"}, headers=auth)
    assert res.json() == {"status": "terminated"}
    assert FakeSandbox.created[0].terminated
