import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { OAuthOperatorService } from "../../src/adapter/oauth-operator.js";
import { fileOAuthOperatorService, oauthLoginCommand, resolveOAuthApplication, OAuthReauthorizationRequiredError, OAuthOperatorError } from "../../src/adapter/oauth-operator.js";
import { runCli } from "../../src/cli/index.js";
import { startOAuthProtectedMcpFixture } from "../fixtures/oauth-protected-mcp.js";

import { shellWords } from "../installer/helpers.js";

afterEach(() => vi.unstubAllEnvs());

class MemoryWriter {
  text = "";
  write(chunk: string | Uint8Array): boolean {
    this.text += chunk.toString();
    return true;
  }
}

function service(): OAuthOperatorService {
  return {
    login: vi.fn(async (request) => ({
      status: "oauth_login_required" as const,
      applicationDid: request.applicationDid,
      resourceUrl: request.resourceUrl,
      operatorCommand: oauthLoginCommand(request),
    })),
    status: vi.fn(async (request) => ({
      status: "authorized" as const,
      applicationDid: request.applicationDid,
      issuer: "https://auth.example",
      resource: "https://mcp.example/tools",
      clientMode: "cimd" as const,
      scopes: ["mcp:tools"],
      refreshable: true,
      reauthorizationRequired: false,
    })),
    logout: vi.fn(async (request) => ({
      status: "logged_out" as const,
      applicationDid: request.applicationDid,
      localCredentialsDeleted: true,
      remoteRevocation: "unavailable" as const,
    })),
  };
}

const applicationDid = "did:web:netlify.example";
const resourceUrl = "https://mcp.netlify.com/mcp";
const session = "netlify-production";
const credentialHandle = "netlify-oauth-token";
const resolveOAuthDeployment = vi.fn(async (_configDir: string, selectedDid: string) => ({
  applicationDid: selectedDid,
  resourceUrl,
  session,
  credentialHandle,
  refreshScope: "offline_access",
  client: { type: "auto" as const },
  refresh: { safetyWindowMs: 60_000, jitterMaxMs: 30_000 },
}));

describe("OAuth operator CLI", () => {
  it("completes login, persists a redacted status, and deletes the local session", async () => {
    const fixture = await startOAuthProtectedMcpFixture();
    const sessionDir = await mkdtemp(join(tmpdir(), "mpas-oauth-session-"));
    const service = fileOAuthOperatorService({
      credentialDir: sessionDir,
      testOnlyAllowHttpLoopback: true,
      onAuthorizationUrl: async (url) => {
        const redirect = new URL(url.searchParams.get("redirect_uri")!);
        redirect.searchParams.set("code", "fixture-code");
        redirect.searchParams.set("state", url.searchParams.get("state")!);
        await fetch(redirect);
      },
    });
    try {
      await expect(service.login({
        applicationDid,
        resourceUrl: fixture.resourceUrl,
        session,
        credentialHandle,
        scopes: ["mcp:tools"],
        openBrowser: false,
      })).resolves.toMatchObject({ status: "authorized", refreshable: true });
      const status = await service.status({ applicationDid, resourceUrl: fixture.resourceUrl, session, credentialHandle });
      expect(status).toMatchObject({ status: "authorized", scopes: expect.arrayContaining(["mcp:tools", "offline_access"]) });
      expect(JSON.stringify(status)).not.toContain("fixture-access-token");
      await expect(service.logout({ applicationDid, resourceUrl: fixture.resourceUrl, session, credentialHandle }))
        .resolves.toMatchObject({ status: "logged_out", localCredentialsDeleted: true });
      await expect(service.status({ applicationDid, resourceUrl: fixture.resourceUrl, session, credentialHandle }))
        .resolves.toMatchObject({ status: "oauth_login_required" });
    } finally {
      await fixture.close();
    }
  });

  it("requires an Application DID selector", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const result = await runCli(["oauth", "status"], { stdout, stderr });
    expect(result.exitCode).toBe(2);
    expect(stderr.text).toContain("--application-did <did>");
  });

  it("delegates operator login and honors print-only mode", async () => {
    const oauthOperator = service();
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const result = await runCli([
      "oauth", "login", "--application-did", applicationDid, "--no-browser",
    ], { stdout, stderr }, { oauthOperator, resolveOAuthDeployment });

    expect(result.exitCode).toBe(0);
    expect(oauthOperator.login).toHaveBeenCalledWith({
      applicationDid,
      resourceUrl,
      session,
      credentialHandle,
      refreshScope: "offline_access",
      client: { type: "auto" },
      refresh: { safetyWindowMs: 60_000, jitterMaxMs: 30_000 },
      openBrowser: false,
    });
    expect(JSON.parse(stdout.text)).toMatchObject({ status: "oauth_login_required" });
  });

  it.each(["status", "logout"] as const)("delegates oauth %s", async (command) => {
    const oauthOperator = service();
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const result = await runCli([
      "oauth", command, "--application-did", applicationDid,
    ], { stdout, stderr }, { oauthOperator, resolveOAuthDeployment });
    expect(result.exitCode).toBe(0);
    expect(oauthOperator[command]).toHaveBeenCalledWith({
      applicationDid,
      resourceUrl,
      session,
      credentialHandle,
      refreshScope: "offline_access",
      client: { type: "auto" },
      refresh: { safetyWindowMs: 60_000, jitterMaxMs: 30_000 },
    });
    expect(JSON.parse(stdout.text)).not.toHaveProperty("accessToken");
  });

  it("shell-quotes the exact operator command", () => {
    expect(oauthLoginCommand({ applicationDid, resourceUrl, session, credentialHandle }))
      .toBe(`mpas oauth login --application-did '${applicationDid}'`);
  });

  it("resolves one HTTP application without loading its plugin", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "mpas-oauth-config-"));
    await writeFile(join(configDir, "netlify.json"), JSON.stringify({
      type: "MpasAdapterDeploymentConfig",
      target: { applicationDid },
      credentialBindings: [{ credentialHandle, provider: "file" }],
      executionTarget: { type: "mcp.http", url: resourceUrl, auth: { type: "oauth2", session } },
      plugin: { path: "missing-plugin.json" },
    }));

    await expect(resolveOAuthApplication(configDir, applicationDid)).resolves.toEqual({
      applicationDid,
      resourceUrl,
      session,
      credentialHandle,
      refreshScope: "offline_access",
      client: { type: "auto" },
      refresh: { safetyWindowMs: 60_000, jitterMaxMs: 30_000 },
    });
  });

  it("rejects non-HTTP and duplicate application matches", async () => {
    const configDir = await mkdtemp(join(tmpdir(), "mpas-oauth-config-"));
    await writeFile(join(configDir, "one.json"), JSON.stringify({
      type: "MpasAdapterDeploymentConfig",
      target: { applicationDid },
      executionTarget: { type: "mcp.stdio", command: "node" },
    }));
    await expect(resolveOAuthApplication(configDir, applicationDid))
      .rejects.toThrow("must use an mcp.http execution target");

    await writeFile(join(configDir, "one.json"), JSON.stringify({
      type: "MpasAdapterDeploymentConfig",
      target: { applicationDid },
      credentialBindings: [{ credentialHandle, provider: "file" }],
      executionTarget: { type: "mcp.http", url: resourceUrl, auth: { type: "oauth2", session } },
    }));
    await writeFile(join(configDir, "two.json"), JSON.stringify({
      type: "MpasAdapterDeploymentConfig",
      target: { applicationDid },
      credentialBindings: [{ credentialHandle: "other-oauth-token", provider: "file" }],
      executionTarget: { type: "mcp.http", url: "https://other.example/mcp", auth: { type: "oauth2", session: "other" } },
    }));
    await expect(resolveOAuthApplication(configDir, applicationDid))
      .rejects.toThrow("Multiple deployment configs");
  });
});

it("pins the account in OAuth warning advice as well as JSON operator commands", async () => {
  vi.stubEnv("MPAS_HOME", "warning account");
  const oauthOperator = service();
  oauthOperator.login = vi.fn(async () => ({
    status: "authorized" as const, applicationDid, issuer: "https://auth.example", resource: resourceUrl,
    clientMode: "cimd" as const, scopes: [], refreshable: false, reauthorizationRequired: false,
    warnings: [{ code: "OAUTH_REFRESH_TOKEN_NOT_ISSUED" as const, message: "Re-run mpas oauth login after confirming the refresh scope is granted." }],
  }));
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  expect((await runCli(["oauth", "login", "--application-did", applicationDid], { stdout, stderr },
    { oauthOperator, resolveOAuthDeployment })).exitCode).toBe(0);
  const warning = JSON.parse(stdout.text).warnings[0].message;
  expect(warning).toContain(`--home '${resolve("warning account")}'`);
  expect(stderr.text).toContain(warning);
});

it.each(["flag", "environment"])("preserves the %s account and overrides in every OAuth recovery path", async (selection) => {
  const home = "relative account $x 'quoted'";
  const paths = { config: "config with spaces", credentials: "credentials 'quoted'", key: "keys with spaces/adapter.json" };
  vi.stubEnv("MPAS_HOME", selection === "environment" ? home : "/unused-account");
  vi.stubEnv("MPAS_CONFIG_DIR", paths.config);
  vi.stubEnv("MPAS_CREDENTIAL_DIR", paths.credentials);
  vi.stubEnv("MPAS_ADAPTER_KEY", paths.key);
  const homeArgs = selection === "flag" ? ["--home", home] : [];
  for (const outcome of ["missing", "reauthorize", "operator-error", "authorized-recovery"]) {
    const oauthOperator = service();
    const bare = oauthLoginCommand({ applicationDid, resourceUrl, session, credentialHandle });
    oauthOperator.status = vi.fn(async () => {
      if (outcome === "reauthorize") throw new OAuthReauthorizationRequiredError(bare);
      if (outcome === "operator-error") throw new OAuthOperatorError("OAUTH_LOGIN_REQUIRED", "Login required");
      if (outcome === "authorized-recovery") return {
        status: "authorized" as const, applicationDid, issuer: "https://auth.example", resource: resourceUrl,
        clientMode: "cimd" as const, scopes: [], refreshable: false, reauthorizationRequired: true, operatorCommand: bare,
      };
      return { status: "oauth_login_required" as const, applicationDid, resourceUrl, operatorCommand: bare };
    });
    const stdout = new MemoryWriter();
    const result = await runCli(["oauth", "status", "--application-did", applicationDid, ...homeArgs],
      { stdout, stderr: new MemoryWriter() }, { oauthOperator, resolveOAuthDeployment });
    expect(result.exitCode).toBe(outcome === "reauthorize" || outcome === "operator-error" ? 1 : 0);
    const response = JSON.parse(stdout.text);
    const words = shellWords(response.operatorCommand);
    expect(words).toEqual(["mpas", "oauth", "login", "--application-did", applicationDid,
      "--home", resolve(home), "--config-dir", resolve(paths.config),
      "--credential-dir", resolve(paths.credentials), "--adapter-key", resolve(paths.key)]);
    if (outcome === "reauthorize") expect(response.message).toContain(response.operatorCommand);
    vi.stubEnv("MPAS_HOME", "/different-account");
    expect((await runCli(words.slice(1), { stdout: new MemoryWriter(), stderr: new MemoryWriter() },
      { oauthOperator, resolveOAuthDeployment })).exitCode).toBe(0);
    expect(resolveOAuthDeployment).toHaveBeenLastCalledWith(resolve(paths.config), applicationDid);
    vi.stubEnv("MPAS_HOME", selection === "environment" ? home : "/unused-account");
  }
});

it("preserves flag-specific OAuth paths over environment paths in login advice", async () => {
  vi.stubEnv("MPAS_HOME", "account with spaces");
  for (const name of ["MPAS_CONFIG_DIR", "MPAS_CREDENTIAL_DIR", "MPAS_ADAPTER_KEY"]) vi.stubEnv(name, "/wrong");
  const stdout = new MemoryWriter();
  const result = await runCli(["oauth", "login", "--application-did", applicationDid,
    "--config-dir", "flag config", "--credential-dir", "flag credentials", "--adapter-key", "flag key"],
    { stdout, stderr: new MemoryWriter() }, { oauthOperator: service(), resolveOAuthDeployment });
  expect(result.exitCode).toBe(0);
  expect(shellWords(JSON.parse(stdout.text).operatorCommand)).toEqual([
    "mpas", "oauth", "login", "--application-did", applicationDid, "--home", resolve("account with spaces"),
    "--config-dir", resolve("flag config"), "--credential-dir", resolve("flag credentials"), "--adapter-key", resolve("flag key"),
  ]);
});

it.each(["flag", "environment"])("pins default OAuth paths for a real missing session selected by %s", async selection => {
  const home = await mkdtemp(join(tmpdir(), "mpas oauth home "));
  try {
    for (const name of ["MPAS_CONFIG_DIR", "MPAS_CREDENTIAL_DIR", "MPAS_ADAPTER_KEY"]) vi.stubEnv(name, undefined);
    vi.stubEnv("MPAS_HOME", selection === "environment" ? home : "/unused");
    const stdout = new MemoryWriter();
    expect((await runCli(["oauth", "status", "--application-did", applicationDid,
      ...(selection === "flag" ? ["--home", home] : [])], { stdout, stderr: new MemoryWriter() },
      { resolveOAuthDeployment })).exitCode).toBe(0);
    const response = JSON.parse(stdout.text);
    expect(response.status).toBe("oauth_login_required");
    expect(shellWords(response.operatorCommand)).toEqual([
      "mpas", "oauth", "login", "--application-did", applicationDid, "--home", home,
      "--config-dir", join(home, "config"), "--credential-dir", join(home, "credentials"),
      "--adapter-key", join(home, "keys", "signing-key.json"),
    ]);
  } finally { await rm(home, { recursive: true, force: true }); }
});
