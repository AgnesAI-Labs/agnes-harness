#!/usr/bin/env python3
"""Per-layer input size of every saved model request (test-plan item 02). python3 -I, standard library only.

    python3 -I scripts/layers.py --out <out> --arms a,b,bp

Reads the request bodies the proxy saved (<out>/<arm>/requests/<run>/NNN.json.gz: exactly what the product
sent) and each run's result.json (the provider's prompt_tokens per request), and writes
<out>/<arm>/layers.json. No model calls.

Layers, cut from the wire body (README, "结果与 TC 对应"):
  rules    the system message without the two catalog blocks below, plus the context the harness injects as
           user-role messages (`[runtime context]`, `[hook context]`, `[live context …]`, `<system-reminder>`)
  tools    the `tools` array (schemas the model can call now) plus the `<available_deferred_tools>` and
           `<available_skills>` catalog blocks of the system message, or the `[live context …]` message
           that carries the same catalog under the layered assembly (`core:deferred-tools`)
  memory   messages or system blocks that carry memory (`[memory…`, `<memory…`, `[recalled memory…`)
  history  everything else: user prompts, assistant messages with their tool calls, tool results

The provider reports one prompt_tokens figure per request, not one per layer. Each layer's tokens are that
figure split by the layer's share of the serialized characters; that split is an estimate, the request total
is the provider's own number. Requests without a `tools` array (session title and other side requests) are
counted on their own as `side`.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import json
import re
from pathlib import Path

INJECTED = re.compile(r"^\s*(\[runtime context\]|\[hook context\]|\[live context|<system-reminder>)")
MEMORY = re.compile(r"^\s*(\[memory|<memory|\[recalled memory|\[project memory)", re.IGNORECASE)
CATALOG = re.compile(r"<available_deferred_tools>.*?</available_deferred_tools>|<available_skills>.*?</available_skills>", re.DOTALL)
CATALOG_LIVE = re.compile(r"^core:(deferred-tools|skills)\b", re.MULTILINE)
MEMORY_BLOCK = re.compile(r"<memory[^>]*>.*?</memory[^>]*>", re.DOTALL | re.IGNORECASE)


def text_of(message: dict) -> str:
    c = message.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return "".join(b.get("text", "") for b in c if isinstance(b, dict))
    return ""


def layers_of(body: dict) -> dict:
    out = {"rules": 0, "tools": len(json.dumps(body.get("tools", []), ensure_ascii=False)), "memory": 0, "history": 0}
    for m in body.get("messages", []):
        text = text_of(m)
        size = len(json.dumps(m, ensure_ascii=False))
        if m.get("role") == "system":
            catalog = sum(len(x) for x in CATALOG.findall(text))
            memory = sum(len(x) for x in MEMORY_BLOCK.findall(text))
            out["tools"] += catalog
            out["memory"] += memory
            out["rules"] += size - catalog - memory
        elif m.get("role") == "user" and MEMORY.match(text):
            out["memory"] += size
        elif m.get("role") == "user" and INJECTED.match(text):
            # The layered assembly carries the deferred-tool catalog as a live-context message.
            out["tools" if CATALOG_LIVE.search(text) else "rules"] += size
        else:
            out["history"] += size
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--arms", required=True)
    args = ap.parse_args()
    out_dir = Path(args.out)
    for arm in args.arms.split(","):
        runs = {}
        for result_file in sorted((out_dir / arm / "runs").glob("*/result.json")):
            result = json.loads(result_file.read_text(encoding="utf-8"))
            run = result["runId"]
            usage = {r["seq"]: r for r in result["usage"]["perRequest"]}
            total = {"rules": 0.0, "tools": 0.0, "memory": 0.0, "history": 0.0}
            first = None
            main_requests = side_requests = side_tokens = main_tokens = 0
            main_seqs: list[int] = []
            tool_names_first: list[str] = []
            prefix_hashes = []
            for f in sorted((out_dir / arm / "requests" / run).glob("*.json.gz")):
                seq = int(f.name.split(".")[0])
                try:
                    body = json.loads(gzip.decompress(f.read_bytes()))
                except Exception:
                    continue
                prompt = (usage.get(seq) or {}).get("prompt")
                if "tools" not in body:
                    side_requests += 1
                    side_tokens += prompt or 0
                    continue
                main_requests += 1
                main_seqs.append(seq)
                chars = layers_of(body)
                whole = sum(chars.values()) or 1
                if prompt is not None:
                    main_tokens += prompt
                    for k in total:
                        total[k] += prompt * chars[k] / whole
                if first is None:
                    first = {"chars": chars, "promptTokens": prompt,
                             "tokens": {k: round((prompt or 0) * chars[k] / whole) for k in chars}}
                    tool_names_first = [t.get("function", {}).get("name", "") for t in body.get("tools", [])]
                # Stable prefix: system text and tool schemas, the part a provider cache can reuse.
                sys_text = "".join(text_of(m) for m in body.get("messages", []) if m.get("role") == "system")
                prefix_hashes.append(hashlib.sha256((sys_text + json.dumps(body.get("tools", []), sort_keys=True)).encode()).hexdigest()[:16])
            runs[run] = {
                "itemId": result["itemId"], "phase": result.get("phase"), "unscored": result.get("unscored"),
                "mainRequests": main_requests, "mainPromptTokens": main_tokens, "mainSeqs": main_seqs,
                "sideRequests": side_requests, "sidePromptTokens": side_tokens,
                "layerTokens": {k: round(v) for k, v in total.items()},
                "firstRequest": first, "toolsInFirstRequest": tool_names_first,
                "distinctPrefixes": len(set(prefix_hashes)), "prefixOfFirstRequest": prefix_hashes[0] if prefix_hashes else None,
            }
        (out_dir / arm / "layers.json").write_text(json.dumps({"arm": arm, "runs": runs}, indent=1) + "\n", encoding="utf-8")
        scored = [r for r in runs.values() if not r["unscored"] and r["phase"] == "main"]
        n = len(scored) or 1
        print(arm, len(scored), "runs; mean layer tokens per run:",
              {k: round(sum(r["layerTokens"][k] for r in scored) / n) for k in ("rules", "tools", "memory", "history")},
              "first-request prefixes:", len({r["prefixOfFirstRequest"] for r in scored}))


if __name__ == "__main__":
    main()
