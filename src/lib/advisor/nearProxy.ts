import {
  clientPubHex,
  createClientKeys,
  decryptFromModel,
  encryptToModel,
  type ClientKeys,
} from "@/lib/advisor/e2ee";
import { ADVISOR_MODELS, IMAGE_MODEL, type AttestableModel } from "@/lib/advisor/models";
import type { VerifiedModelAttestation } from "@nearai/inference-sdk";
import { ed25519 } from "@noble/curves/ed25519";
import { sessionHeaders } from "@/lib/credits/client";
import { parseUsage, type TokenUsage } from "@/lib/advisor/usage";
import { checkNearDeployment, DeploymentNotRecognised, type DeploymentCheck } from "@/lib/advisor/nearDeployment";

const PROXY = "/agent/api/near";

/**
 * `enforce` (default): an enclave whose deployment is not NEAR's known one gets nothing.
 * `warn`: it is used, and the proof panel says the deployment was not recognised. Only for the
 * hours between a NEAR launcher update and adding its template to `nearDeployment.ts`.
 */
const DEPLOYMENT_CHECK: "enforce" | "warn" = process.env.NEXT_PUBLIC_NEAR_DEPLOYMENT_CHECK === "warn" ? "warn" : "enforce";
const PROVEN_FILES_KEY = "agent.near.proven-deployment-files.v1";

/** Deployment files already matched against NEAR's repository; immutable, so kept across reloads. */
function provenFilesCache() {
  let seen: Set<string>;
  try {
    seen = new Set(JSON.parse(window.localStorage.getItem(PROVEN_FILES_KEY) ?? "[]") as string[]);
  } catch {
    seen = new Set();
  }
  return {
    has: (key: string) => seen.has(key),
    add: (key: string) => {
      seen.add(key);
      try {
        window.localStorage.setItem(PROVEN_FILES_KEY, JSON.stringify([...seen].slice(-200)));
      } catch {
        /* private mode: check again next time */
      }
    },
  };
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

/** What the NEAR SDK verified before we encrypt anything to this model. */
export type AttestationSummary = {
  /** Intel TDX quote verified; TCB status accepted by the SDK's default policy. */
  tcbStatus: string;
  /** NVIDIA GPU evidence is required, so a verified model always has it. */
  gpuEvidence: "verified" | "not_provided";
  /** Model signer bound to our nonce in the verified quote. */
  signingAddress: string;
  verifiedAt: number;
  /** NEAR's launcher, manager and published deployment files (nearDeployment.ts), or not recognised in `warn` mode. */
  deployment: { status: "pinned"; check: DeploymentCheck } | { status: "unrecognised"; reason: string };
};

export type AttestedModel = {
  model: AttestableModel;
  modelPubKeyHex: string;
  nonce: string;
  attestation: AttestationSummary;
  /** SDK results kept in memory; response signatures must match one of these signers. */
  verifiedAttestations: readonly VerifiedModelAttestation[];
};

import { latestImagesOnly, type ContentPart } from "./images.ts";
import { refusalMessage } from "./refusals.ts";
export type { ContentPart };

export type ChatMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "user"; content: ContentPart[] }
  | {
      role: "assistant";
      content: string | null;
      tool_calls: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

async function proxyFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${PROXY}/${path}`, {
    ...init,
    cache: "no-store",
    headers: {
      ...(init?.headers ?? {}),
      ...sessionHeaders(),
      "x-no-aliasing": "true",
    },
  });
}

/**
 * Use the first of `candidates` whose NEAR attestation verifies, with the E2EE key bound to it.
 * `@nearai/inference-sdk` checks every attestation: Intel TDX quote and TCB status, report data
 * binding our fresh nonce and the signer, RTMR3 event log, MRCONFIGID, and NVIDIA GPU evidence
 * when present (collateral via NEAR AI's CORS proxies). Every attestation must pass and they must
 * agree on the key; otherwise we try the next candidate and never send anything to this one.
 * The SDK is loaded on first use so it stays out of the page's initial bundle.
 */
export async function pickAttestedModel(candidates: readonly AttestableModel[]): Promise<AttestedModel> {
  const errors: string[] = [];
  for (const model of candidates) {
    try {
      return await verifyModel(model);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }
  // The primary model's reason is the one worth reading; the fallback usually fails the same way.
  throw new Error(errors[0] ?? "No model to verify");
}

async function verifyModel(preferred: AttestableModel): Promise<AttestedModel> {
  if (preferred !== IMAGE_MODEL && !(ADVISOR_MODELS as readonly string[]).includes(preferred)) {
    throw new Error(`Model not allowed: ${preferred}`);
  }
  const { AttestationClient, verifyModelAttestation } = await import("@nearai/inference-sdk");
  const client = new AttestationClient({ baseUrl: `${window.location.origin}${PROXY}/v1` });
  try {
    const fetched = await client.fetchModelAttestations({ model: preferred, signingAlgo: "ed25519" });
    if (fetched.attestations.length === 0) {
      throw new Error(`No NEAR attestation for ${preferred}`);
    }
    // Without a deployment check the SDK accepts any code on any genuine TDX machine, including a
    // machine rented by whoever answers the attestation request (our own proxy, for one).
    const cache = provenFilesCache();
    const deployments: AttestationSummary["deployment"][] = [];
    const verified = await Promise.all(
      fetched.attestations.map((attestation) =>
        verifyModelAttestation({
          attestation,
          clientBinding: fetched.clientBinding,
          policy: { gpuEvidence: "required" },
          verifiers: {
            deployment: async (deployment) => {
              try {
                deployments.push({ status: "pinned", check: await checkNearDeployment(deployment, { fetchText, cache }) });
              } catch (error) {
                if (DEPLOYMENT_CHECK === "enforce" || !(error instanceof DeploymentNotRecognised)) throw error;
                deployments.push({ status: "unrecognised", reason: error.message });
              }
            },
          },
        })
      )
    );
    const unrecognised = deployments.find((d) => d.status === "unrecognised");
    if (deployments.length !== verified.length) throw new Error("Deployment check did not run for every attestation");
    const keys = new Set(verified.map((v) => v.signingPublicKey).filter((k): k is string => Boolean(k)));
    if (keys.size !== 1) {
      throw new Error(`Attestation for ${preferred} has ${keys.size} distinct E2EE keys`);
    }
    const [key] = keys;
    const first = verified[0];
    return {
      model: preferred,
      modelPubKeyHex: key,
      nonce: fetched.clientBinding.nonce,
      attestation: {
        tcbStatus: first.tcbStatus,
        gpuEvidence: verified.every((v) => v.gpuEvidence === "verified") ? "verified" : "not_provided",
        signingAddress: first.signer.signingAddress,
        verifiedAt: Date.now(),
        deployment: unrecognised ?? deployments[0],
      },
      verifiedAttestations: verified,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Attestation failed for ${preferred}: ${detail}`);
  }
}

export function createSessionKeys(): ClientKeys {
  return createClientKeys();
}

type ToolDef = {
  type: "function";
  function: { name: string; description: string; parameters: unknown };
};

async function encryptTools(tools: ToolDef[], modelPub: string) {
  return Promise.all(
    tools.map(async (tool) => ({
      type: "function" as const,
      function: {
        name: await encryptToModel(tool.function.name, modelPub),
        description: await encryptToModel(tool.function.description, modelPub),
        parameters: await encryptToModel(JSON.stringify(tool.function.parameters), modelPub),
      },
    }))
  );
}

async function encryptMessages(messages: ChatMessage[], modelPub: string): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const message of latestImagesOnly(messages)) {
    if (message.role === "tool") {
      out.push({
        role: "tool",
        tool_call_id: message.tool_call_id,
        content: await encryptToModel(message.content, modelPub),
      });
      continue;
    }
    if (message.role === "assistant" && "tool_calls" in message && message.tool_calls) {
      out.push({
        role: "assistant",
        content: message.content ? await encryptToModel(message.content, modelPub) : null,
        tool_calls: await Promise.all(
          message.tool_calls.map(async (tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: await encryptToModel(tc.function.name, modelPub),
              arguments: await encryptToModel(tc.function.arguments || "{}", modelPub),
            },
          }))
        ),
      });
      continue;
    }
    // Text and image parts are encrypted together as one JSON string, as @nearai/inference-sdk does:
    // the picture never leaves the browser in clear.
    const content = Array.isArray(message.content) ? JSON.stringify(message.content) : message.content ?? "";
    out.push({
      role: message.role,
      content: await encryptToModel(content, modelPub),
    });
  }
  return out;
}

export type StreamHandlers = {
  onText?: (chunk: string) => void;
  onStatus?: (status: string) => void;
};

/** Exact bytes of one completion, kept so the browser can check NEAR's signature over them. */
export type CompletionEvidence = {
  completionId: string;
  requestBody: Uint8Array;
  responseBody: Uint8Array;
};

export type StreamResult = {
  text: string;
  toolCalls: { id: string; name: string; arguments: string }[];
  inferenceId: string | null;
  evidence: CompletionEvidence | null;
  usage: TokenUsage | null;
};

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export async function streamChatCompletion(options: {
  attested: AttestedModel;
  keys: ClientKeys;
  messages: ChatMessage[];
  /** Omit or pass [] for free playground (no function tools). */
  tools?: ToolDef[];
  handlers?: StreamHandlers;
}): Promise<StreamResult> {
  const { attested, keys, messages, tools, handlers } = options;
  const encryptedTools =
    tools && tools.length > 0 ? await encryptTools(tools, attested.modelPubKeyHex) : undefined;
  const body = {
    model: attested.model,
    messages: await encryptMessages(messages, attested.modelPubKeyHex),
    ...(encryptedTools ? { tools: encryptedTools } : {}),
    max_tokens: 900,
    stream: true,
    // Final chunk carries token counts in plain text; the proxy meters them per wallet.
    stream_options: { include_usage: true },
    reasoning_effort: "low",
  };

  const requestJson = JSON.stringify(body);
  const response = await proxyFetch("v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signing-Algo": "ed25519",
      "X-Client-Pub-Key": clientPubHex(keys),
      "X-Model-Pub-Key": attested.modelPubKeyHex,
      "X-Encryption-Version": "2",
      "X-Encrypt-All-Fields": "true",
    },
    body: requestJson,
  });

  if (!response.ok || !response.body) {
    // The proxy's own refusals are written for people; the rest gets a plain sentence (refusals.ts).
    throw new Error(refusalMessage(response.status, await response.text().catch(() => ""), "Chat"));
  }

  const inferenceId = response.headers.get("inference-id");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  let completionId = "";
  let usage: TokenUsage | null = null;
  const rawChunks: Uint8Array[] = [];
  const toolMap = new Map<number, { id: string; name: string; arguments: string }>();

  // Every streamed field must decrypt with our key. A field that does not is either tampering or
  // a reply that did not come from the attested model, so the whole answer is rejected.
  const tryDecrypt = async (value: string) => {
    try {
      return await decryptFromModel(value, keys.xSecret);
    } catch {
      throw new Error("A reply field did not decrypt with this session's key; the answer was discarded.");
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    rawChunks.push(value);
    buffer += decoder.decode(value, { stream: true });
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      newline = buffer.indexOf("\n");
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      let parsed: {
        id?: string;
        choices?: { delta?: { content?: string; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[] } }[];
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      if (!completionId && typeof parsed.id === "string") completionId = parsed.id;
      usage = parseUsage((parsed as { usage?: unknown }).usage) ?? usage;
      const delta = parsed.choices?.[0]?.delta ?? {};
      if (delta.content) {
        const piece = await tryDecrypt(delta.content);
        if (piece) {
          text += piece;
          handlers?.onText?.(piece);
        }
      }
      for (const tc of delta.tool_calls ?? []) {
        const index = tc.index ?? 0;
        const current = toolMap.get(index) ?? { id: "", name: "", arguments: "" };
        if (tc.id) current.id = tc.id;
        if (tc.function?.name) current.name += await tryDecrypt(tc.function.name);
        if (tc.function?.arguments) current.arguments += await tryDecrypt(tc.function.arguments);
        toolMap.set(index, current);
      }
    }
  }

  return {
    text: text.replace(/^\n+/, ""),
    toolCalls: [...toolMap.values()].filter((t) => t.id && t.name),
    inferenceId,
    evidence: completionId
      ? { completionId, requestBody: new TextEncoder().encode(requestJson), responseBody: concatBytes(rawChunks) }
      : null,
    usage,
  };
}

export type AnswerProof = {
  verified: boolean;
  /** Not fully verified, but the answer itself is signed by the attested enclave (request hash unmatched). */
  answerSigned?: boolean;
  /** provider_tee: signed inside the model's TEE by the attested signer. */
  signatureKind?: string;
  signer?: string;
  completionIds: string[];
  error?: string;
  /** First bytes of the last request as it left the browser (ciphertext), for the proof panel. */
  requestExcerpt: string;
  requestBytes: number;
  modelKeyFingerprint: string;
  checkedAt: number;
};

/**
 * Check NEAR's signature over the exact request and response bytes of every completion in a turn,
 * and that the signer is the model whose attestation we verified before encrypting. Signature
 * records expire after about an hour, so this runs right after the answer.
 */
const REQUEST_UNMATCHED =
  "The answer is signed by the attested enclave, but its request hash does not match what this browser sent: NEAR AI's gateway now changes the encrypted request before the model sees it (since 2026-12-03).";

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = bytes.slice().buffer as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

const hexBytes = (hex: string) => Uint8Array.from((hex.replace(/^0x/, "").match(/../g) ?? []).map((h) => Number.parseInt(h, 16)));

/**
 * The part of NEAR's check that still holds when only the request hash differs: the signed text
 * names the model we asked for and the exact response bytes we received, and its ed25519 signature
 * is valid for the attested signer (the caller already matched signer to attestation).
 */
async function checkAnswerSignedByEnclave(
  signature: { signedText: string; signature: string; signer: { signingAddress: string; signingAlgo: string } },
  item: CompletionEvidence
): Promise<void> {
  const [model, , responseHash, ...rest] = signature.signedText.split(":");
  const requested = (JSON.parse(new TextDecoder().decode(item.requestBody)) as { model?: string }).model;
  if (rest.length > 0 || !model || model !== requested) throw new Error("Signed text names a different model");
  if (responseHash !== (await sha256Hex(item.responseBody))) throw new Error("Signed response hash does not match the answer received");
  if (signature.signer.signingAlgo !== "ed25519") throw new Error("Unexpected signing algorithm");
  const ok = ed25519.verify(hexBytes(signature.signature), new TextEncoder().encode(signature.signedText), hexBytes(signature.signer.signingAddress));
  if (!ok) throw new Error("Answer signature is invalid");
}

export async function verifyAnswer(attested: AttestedModel, evidence: CompletionEvidence[]): Promise<AnswerProof> {
  const last = evidence[evidence.length - 1];
  const base: AnswerProof = {
    verified: false,
    completionIds: evidence.map((e) => e.completionId),
    requestExcerpt: last ? new TextDecoder().decode(last.requestBody.slice(0, 600)) : "",
    requestBytes: last?.requestBody.length ?? 0,
    modelKeyFingerprint: `${attested.modelPubKeyHex.slice(0, 8)}…${attested.modelPubKeyHex.slice(-8)}`,
    checkedAt: Date.now(),
  };
  if (evidence.length === 0) return { ...base, error: "No completion id to check" };
  try {
    const { AttestationClient, verifyModelResponse } = await import("@nearai/inference-sdk");
    const client = new AttestationClient({ baseUrl: `${window.location.origin}${PROXY}/v1` });
    let kind = "";
    let signer = "";
    let requestUnmatched = false;
    for (const item of evidence) {
      const signature = await client.fetchCompletionSignature({ completionId: item.completionId, signingAlgo: "ed25519" });
      const attestation = attested.verifiedAttestations.find(
        (v) => v.signer.signingAddress.toLowerCase() === signature.signer.signingAddress.toLowerCase()
      );
      if (!attestation) throw new Error("Signer does not match the attested model");
      try {
        verifyModelResponse({
          requestBody: item.requestBody,
          responseBody: item.responseBody,
          signature,
          attestation,
        });
      } catch (error) {
        // Since 2026-12-03 NEAR's gateway changes the encrypted request before the model sees it, so
        // the enclave signs a request hash this browser cannot reproduce. Everything else is still
        // checked here: same model, the exact response bytes, a valid signature by the attested key.
        if (!/payload_mismatch/.test(error instanceof Error ? error.message : String(error))) throw error;
        await checkAnswerSignedByEnclave(signature, item);
        requestUnmatched = true;
      }
      kind = signature.kind;
      signer = signature.signer.signingAddress;
    }
    return requestUnmatched
      ? { ...base, verified: false, answerSigned: true, signatureKind: kind, signer, error: REQUEST_UNMATCHED }
      : { ...base, verified: true, signatureKind: kind, signer };
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * One picture from the attested image model, end to end encrypted: the prompt is encrypted here to
 * the model's key, and the picture (and the model's revised prompt) come back encrypted to this
 * browser's key. Returns a data URL. Checked against NEAR AI on 2026-11-13 (scripts/near-ai-image-probe.mjs).
 */
export async function generateImage(options: {
  attested: AttestedModel;
  keys: ClientKeys;
  prompt: string;
}): Promise<{ dataUrl: string; revisedPrompt: string | null }> {
  const { attested, keys, prompt } = options;
  const response = await proxyFetch("v1/images/generations", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Signing-Algo": "ed25519",
      "X-Client-Pub-Key": clientPubHex(keys),
      "X-Model-Pub-Key": attested.modelPubKeyHex,
      "X-Encryption-Version": "2",
      "X-Encrypt-All-Fields": "true",
    },
    body: JSON.stringify({
      model: attested.model,
      prompt: await encryptToModel(prompt, attested.modelPubKeyHex),
      size: "1024x1024",
      n: 1,
      response_format: "b64_json",
    }),
  });
  if (!response.ok) throw new Error(refusalMessage(response.status, await response.text().catch(() => ""), "Picture"));
  const json = (await response.json()) as { data?: { b64_json?: string; revised_prompt?: string }[] };
  const item = json.data?.[0];
  if (!item?.b64_json) throw new Error("The image model returned no picture.");
  let base64: string;
  try {
    base64 = await decryptFromModel(item.b64_json, keys.xSecret);
  } catch {
    throw new Error("The picture could not be decrypted with this browser's key; nothing is shown.");
  }
  const mime = base64.startsWith("iVBOR") ? "image/png" : base64.startsWith("UklGR") ? "image/webp" : "image/jpeg";
  let revisedPrompt: string | null = null;
  if (item.revised_prompt) revisedPrompt = await decryptFromModel(item.revised_prompt, keys.xSecret).catch(() => null);
  return { dataUrl: `data:${mime};base64,${base64}`, revisedPrompt };
}
