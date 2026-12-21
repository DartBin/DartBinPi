import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  buildDiscoveryRequestHeaders,
  isLikelyNewChatModelCandidate,
  mergeDiscoveredModelsIntoProvider,
  shouldRefreshRollingUpstreamName,
  syncBuiltinProvidersLiveModels,
  syncCustomProvidersModels,
} = await jiti.import("./provider-model-refresh.ts");

test("mergeDiscoveredModelsIntoProvider preserves user overrides while adding new models, backfilling capabilities, and updating rolling version names (1017 -> 1214)", () => {
  const existingProvider = {
    baseUrl: "http://127.0.0.1:8000/v1",
    api: "openai-completions",
    models: [
      {
        id: "qwen4-35b-a3b",
        name: "My Custom Qwen4",
        contextWindow: 131072,
        samplingParams: { temperature: 0.2 },
      },
      {
        id: "deepseek-flash",
        name: "DeepSeek V4.1 Flash 1017",
        contextWindow: 1000000,
      },
    ],
  };

  const discovered = [
    {
      id: "qwen4-35b-a3b",
      name: "Upstream Qwen4 Name",
      contextWindow: 65536,
      maxTokens: 16384,
      reasoning: true,
      input: ["text", "image"],
    },
    {
      id: "deepseek-flash",
      name: "DeepSeek V4.1 Flash 1214",
      contextWindow: 1048576,
      maxTokens: 393216,
      reasoning: true,
    },
    {
      id: "deepseek-v4.1-flash-1214",
      name: "DeepSeek V4.1 Flash 1214 (Pinned)",
      contextWindow: 1048576,
      reasoning: true,
    },
  ];

  const result = mergeDiscoveredModelsIntoProvider(existingProvider, discovered);
  assert.equal(result.changed, true);
  assert.equal(result.addedCount, 1);
  assert.equal(result.nextProvider.models.length, 3);

  // Intentional custom user nickname stays untouched.
  const first = result.nextProvider.models[0];
  assert.equal(first.name, "My Custom Qwen4");
  assert.equal(first.contextWindow, 131072);
  assert.deepEqual(first.samplingParams, { temperature: 0.2 });
  assert.equal(first.maxTokens, 16384);
  assert.equal(first.reasoning, true);
  assert.deepEqual(first.input, ["text", "image"]);

  // Rolling upstream display name (1017 -> 1214) updates automatically!
  const second = result.nextProvider.models[1];
  assert.equal(second.id, "deepseek-flash");
  assert.equal(second.name, "DeepSeek V4.1 Flash 1214");
  assert.equal(second.maxTokens, 393216);

  // Newly discovered model is appended cleanly.
  const third = result.nextProvider.models[2];
  assert.equal(third.id, "deepseek-v4.1-flash-1214");

  // Second pass with identical discovered list reports changed=false.
  const repeat = mergeDiscoveredModelsIntoProvider(result.nextProvider, discovered);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.addedCount, 0);
});

test("shouldRefreshRollingUpstreamName distinguishes rolling date bumps from custom user nicknames", () => {
  assert.equal(
    shouldRefreshRollingUpstreamName("DeepSeek V4.1 Flash 1017", "DeepSeek V4.1 Flash 1214", "deepseek-flash"),
    true,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("DeepSeek V4.1 Flash 1017", "DeepSeek-V4.1-Flash", "deepseek-v4.1-flash"),
    true,
  );
  assert.equal(
    shouldRefreshRollingUpstreamName("My Custom Qwen4", "Qwen4 35B A3B", "qwen4-35b-a3b"),
    false,
  );
});

test("isLikelyNewChatModelCandidate filters out embedding, TTS, whisper, image, and legacy clutter models", () => {
  assert.equal(isLikelyNewChatModelCandidate({ object: "model" }, "deepseek-v4.1-flash-1214"), true);
  assert.equal(isLikelyNewChatModelCandidate({ object: "model" }, "text-embedding-3-large"), false);
  assert.equal(isLikelyNewChatModelCandidate({ object: "model" }, "whisper-1"), false);
  assert.equal(isLikelyNewChatModelCandidate({ type: "embedding" }, "bge-m3"), false);
  assert.equal(isLikelyNewChatModelCandidate({ output_modalities: ["image"] }, "imagen-4"), false);
  assert.equal(isLikelyNewChatModelCandidate({ object: "model" }, "gpt-3.5-turbo-0125"), false);
});

test("buildDiscoveryRequestHeaders sets protocol-appropriate auth headers", () => {
  const openaiHeaders = buildDiscoveryRequestHeaders("openai-completions", "sk-test", {});
  assert.equal(openaiHeaders.get("authorization"), "Bearer sk-test");
  assert.equal(openaiHeaders.get("accept"), "application/json");

  const anthropicHeaders = buildDiscoveryRequestHeaders("anthropic-messages", "sk-ant", {});
  assert.equal(anthropicHeaders.get("x-api-key"), "sk-ant");
  assert.equal(anthropicHeaders.get("anthropic-version"), "2023-06-01");

  const googleHeaders = buildDiscoveryRequestHeaders("google-generative-ai", "ai-key", {});
  assert.equal(googleHeaders.get("x-goog-api-key"), "ai-key");
});

test("syncBuiltinProvidersLiveModels updates stale 1017 DeepSeek catalog in models-store.json directly from live api.deepseek.com/models", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "dartbin-builtin-live-test-"));
  const modelsPath = join(tempDir, "models.json");
  const storePath = join(tempDir, "models-store.json");
  try {
    writeFileSync(modelsPath, JSON.stringify({ providers: {} }), "utf8");
    writeFileSync(
      storePath,
      JSON.stringify({
        deepseek: {
          models: [
            {
              id: "deepseek-flash",
              name: "DeepSeek V4.1 Flash 1017",
              api: "openai-completions",
              provider: "deepseek",
              baseUrl: "https://api.deepseek.com",
              reasoning: true,
              contextWindow: 1000000,
              maxTokens: 384000,
              compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true },
              type: "chat",
            },
          ],
          lastModified: Date.parse("2026-12-01T00:00:00Z"),
          checkedAt: Date.parse("2026-12-01T00:00:00Z"),
        },
      }),
      "utf8",
    );

    let refreshedOfflineProviders = null;
    const fakeRuntime = {
      getProviders: () => [{ id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com" }],
      getRegisteredProviderIds: () => [],
      hasConfiguredAuth: (id) => id === "deepseek",
      getModels: () => [
        {
          id: "deepseek-flash",
          name: "DeepSeek V4.1 Flash 1017",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: "https://api.deepseek.com",
          reasoning: true,
          thinkingLevelMap: { low: "low", high: "high", max: "max" },
          input: ["text", "image"],
          contextWindow: 1000000,
          maxTokens: 384000,
          compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true },
          type: "chat",
        },
        {
          id: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: "https://api.deepseek.com",
          reasoning: true,
          input: ["text"],
          contextWindow: 1000000,
          maxTokens: 384000,
          compat: { thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true },
          type: "chat",
        },
      ],
      getAuth: async () => ({ auth: { apiKey: "sk-ds-live" } }),
      refresh: async (opts) => {
        refreshedOfflineProviders = opts?.providers ?? [];
      },
    };

    const fakeFetch = async (url) => {
      const target = String(url);
      if (target === "https://api.deepseek.com/models") {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "deepseek-flash",
                object: "model",
                owned_by: "deepseek",
                name: "DeepSeek-V4.1-Flash-1214",
                context_window: 1048576,
                max_output_tokens: 393216,
                input_modalities: ["text", "image"],
                output_modalities: ["text"],
              },
              {
                id: "deepseek-v4-pro",
                object: "model",
                owned_by: "deepseek",
                name: "DeepSeek V4 Pro",
                context_window: 1000000,
                max_output_tokens: 384000,
              },
              {
                id: "deepseek-v4.1-flash-1214",
                object: "model",
                owned_by: "deepseek",
                name: "DeepSeek V4.1 Flash 1214",
                context_window: 1048576,
                max_output_tokens: 393216,
                input_modalities: ["text", "image"],
                effort: { supported_levels: ["low", "high", "max"] },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    };

    const res = await syncBuiltinProvidersLiveModels({
      provider: "deepseek",
      modelsPath,
      modelsStorePath: storePath,
      enablePiDevForwardCatalog: false,
      fetchImpl: fakeFetch,
      getRuntime: async () => fakeRuntime,
    });

    assert.equal(res.completed, true);
    assert.equal(res.changed, true);
    assert.equal(res.addedCount, 1);
    assert.ok(res.updatedCount >= 1);
    assert.deepEqual(refreshedOfflineProviders, ["deepseek"]);

    const savedStore = JSON.parse(readFileSync(storePath, "utf8"));
    const dsModels = savedStore.deepseek.models;
    const flash = dsModels.find((m) => m.id === "deepseek-flash");
    assert.equal(flash.name, "DeepSeek-V4.1-Flash-1214");
    assert.equal(flash.contextWindow, 1048576);
    assert.equal(flash.maxTokens, 393216);

    const pinned1214 = dsModels.find((m) => m.id === "deepseek-v4.1-flash-1214");
    assert.ok(pinned1214);
    assert.equal(pinned1214.name, "DeepSeek V4.1 Flash 1214");
    assert.equal(pinned1214.compat.thinkingFormat, "deepseek");
    assert.equal(pinned1214.reasoning, true);
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("syncCustomProvidersModels discovers and persists new models from custom models.json endpoints without touching unreachable providers", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "dartbin-provider-refresh-test-"));
  const modelsPath = join(tempDir, "models.json");
  try {
    writeFileSync(
      modelsPath,
      JSON.stringify(
        {
          providers: {
            "local-vllm": {
              baseUrl: "http://127.0.0.1:18080/v1",
              api: "openai-completions",
              models: [{ id: "qwen4-35b" }],
            },
            "offline-box": {
              baseUrl: "http://127.0.0.1:19999/v1",
              api: "openai-completions",
              models: [{ id: "kept-offline-model" }],
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const fakeFetch = async (url) => {
      const target = String(url);
      if (target.includes("18080")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "qwen4-35b", context_length: 65536 },
              { id: "qwen4-coder-plus", context_length: 131072, reasoning: true },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error("ECONNREFUSED");
    };

    const fakeResolveAuth = async (_providerId, entry) => ({
      apiKey: typeof entry.apiKey === "string" ? entry.apiKey : undefined,
      headers: {},
      baseUrl: typeof entry.baseUrl === "string" ? entry.baseUrl : undefined,
      api: typeof entry.api === "string" ? entry.api : "openai-completions",
    });

    const res = await syncCustomProvidersModels({
      modelsPath,
      fetchImpl: fakeFetch,
      resolveAuth: fakeResolveAuth,
      timeoutMs: 2000,
    });

    assert.equal(res.providersChecked, 2);
    assert.equal(res.providersSucceeded, 1);
    assert.equal(res.changed, true);
    assert.equal(res.addedCount, 1);

    const saved = JSON.parse(readFileSync(modelsPath, "utf8"));
    assert.deepEqual(
      saved.providers["local-vllm"].models.map((m) => m.id),
      ["qwen4-35b", "qwen4-coder-plus"],
    );
    assert.equal(saved.providers["local-vllm"].models[0].contextWindow, 65536);
    assert.deepEqual(
      saved.providers["offline-box"].models.map((m) => m.id),
      ["kept-offline-model"],
      "unreachable custom provider must keep all its saved models intact",
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});
