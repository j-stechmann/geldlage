# Geldlage — developer entry points
#
# Quick start:
#   make dev     # llama-server + Next.js app together (offers model download
#                # on first run; Ctrl-C tears down what dev started itself)
#   make stop    # stop llama-server + remove the dev OIDC provider containers
#
# Machine-specific overrides (binary paths, env) belong in Makefile.local
# (gitignored, included below).

# ── LLM configuration ────────────────────────────────────────────────────────
# The pinned model: one exact file from Hugging Face, resolved at a pinned
# revision. `make model` downloads it into $(MODEL_DIR) and records the path
# in $(MODEL_FILE). No Ollama involved anywhere.
# Alternative quant, e.g. unsloth's slightly smaller imatrix build:
#   make model MODEL_HF_REPO=unsloth/Qwen3.8-27B-GGUF MODEL_HF_FILE=Qwen3.8-27B-UD-Q4_K_M.gguf MODEL_HF_REVISION=
#   (MODEL_HF_REVISION= pins nothing / tracks the repo default branch)
#
# The exact target the pinned MTP head was trained for; `make model` only
# auto-downloads the head for this pair. The head is model-specific: `make llm`
# attaches it only when the target is the file `make model` downloaded — set
# LLM_DRAFT_MODEL=/path/to/matching-head.gguf for a different model.
PINNED_MODEL_HF_REPO := ggml-org/Qwen3.8-27B-GGUF
PINNED_MODEL_HF_FILE := Qwen3.8-27B-Q4_K_M.gguf
MODEL_HF_REPO     ?= $(PINNED_MODEL_HF_REPO)
MODEL_HF_FILE     ?= $(PINNED_MODEL_HF_FILE)
MODEL_HF_REVISION ?= 0669b98607d47046c7c2b3f801011d54a08cfccf
MODEL_DIR         ?= models
MODEL_SIZE        ?= 18973870432
MODEL_FILE        ?= .llm-model
LLM_HOST          ?= 127.0.0.1
LLM_PORT          ?= 8080
LLM_CTX           ?= 8192
# Thinking models: `on` lets the model reason before answering (the client
# reserves LLM_REASONING_BUDGET thinking tokens in max_tokens, and the app
# env must set LLM_REASONING=true to match); `off` disables the thinking
# phase entirely. Both spellings are accepted everywhere — `on`/`off`
# (llama-server's flag vocabulary) and `true`/`false` (the app env's) —
# and normalized onto `on`/`off`, so an exported LLM_REASONING=on works for
# the Makefile and the app alike (the app's config normalizes the same
# way). Only on/off/true/false are supported: `auto` would let the model's
# chat template decide per request whether to think, and the client cannot
# reserve max_tokens for a maybe-thinking model.
LLM_REASONING     ?= on
# Server-side cap on thinking tokens (--reasoning-budget). Default 1024:
# sized for the reference machine (Ryzen 5 5600X, 32 GB RAM, RTX 3070 Ti —
# 27B Q4_K_M at ~3.5-4 t/s): covers the model's typical traces while the
# theoretical worst case (full cap + 96-token/item label JSON + prompt
# eval) fits the app's 900 s LLM_TIMEOUT_MS (timeouts are never retried).
# With LLM_REASONING=on the budget must be >= 1: 0 makes llama-server end
# thinking immediately (use LLM_REASONING=off for no thinking), and -1
# (uncapped) is rejected — the client cannot reserve max_tokens for an
# unbounded trace. For app requests this flag is only a fallback cap: the
# client pins its per-request thinking cap (llama.cpp's
# `reasoning_budget_tokens` body field) to the app env's
# LLM_REASONING_BUDGET, so a mismatch cannot truncate app JSON — keep both
# sides aligned anyway so non-app traffic gets a sensible cap.
LLM_REASONING_BUDGET ?= 1024
# Speculative decoding. The MTP head is a separate GGUF from the same
# repository/revision as the target; `ngram-mod` needs no model at all.
# On the 8 GB reference card the head runs on the CPU (`--spec-draft-ngl 0`)
# so it never evicts target layers — measured ~3.5 → ~4.8 t/s decode, with
# unchanged labels. Set LLM_SPEC= to disable; LLM_DRAFT_N_MAX is the draft
# horizon sweep winner (2/3/4 measured; 3 is best on the 5600X).
#
# The MTP head matches the pinned target only. `make llm` attaches it only
# when the target is the file `make model` downloaded; a `MODEL=` path to a
# different model gets none (set LLM_DRAFT_MODEL for a matching head). A
# different repo/quant via MODEL_HF_* still reuses `.llm-draft` (with a note
# when it is the default pinned head), so override DRAFT_HF_REPO/DRAFT_HF_FILE
# when the head differs. `LLM_SPEC=ngram-mod` drafts without any model.
PINNED_DRAFT_HF_REPO := $(PINNED_MODEL_HF_REPO)
PINNED_DRAFT_HF_FILE := mtp-Qwen3.8-27B-Q4_0.gguf
DRAFT_HF_REPO     ?= $(PINNED_DRAFT_HF_REPO)
DRAFT_HF_FILE     ?= $(PINNED_DRAFT_HF_FILE)
# Track the target's pinned revision only for the pinned repo — another repo's
# history rarely contains that sha, so default to its default branch there
# (pin explicitly with DRAFT_HF_REVISION=<sha>).
DRAFT_HF_REVISION ?= $(if $(filter $(PINNED_DRAFT_HF_REPO),$(DRAFT_HF_REPO)),$(MODEL_HF_REVISION),)
DRAFT_SIZE        ?= 1680271936
DRAFT_FILE        ?= .llm-draft
LLM_SPEC          ?= draft-mtp,ngram-mod
LLM_DRAFT_MODEL   ?=
LLM_DRAFT_NGL     ?= 0
LLM_DRAFT_N_MAX   ?= 3
# 6 physical cores on the reference box; prompt processing can use all 12.
# Left empty by default so llama.cpp auto-detects on other machines — set
# them in Makefile.local with a plain `=` (e.g. `LLM_THREADS = 6`) on the
# reference box (measured neutral there). `?=` there would be a no-op: these
# defaults already define the variables (empty), and `?=` only assigns when
# undefined.
LLM_THREADS       ?=
LLM_THREADS_BATCH ?=

# ── Dev OIDC provider (Authentik in containers) ─────────────────────────────
# Throwaway Authentik stack (compose.dev.yaml) for the mandatory OIDC login
# (ADR-0032). OIDC_PORT is what the app's OIDC_ISSUER_URL points at
# (issuer: http://localhost:$(OIDC_PORT)/application/o/geldlage/).
#
# OIDC_CTL / OIDC_COMPOSE_CMD select the container engine: Docker (incl. the
# podman-docker shim) by default, rootless Podman via Makefile.local:
#   OIDC_CTL         = podman
#   OIDC_COMPOSE_CMD = podman-compose
# Everything below only relies on the shared CLI surface (`ps --quiet`,
# `--env-file`, `--quiet-pull`, the com.docker.compose.project label), which
# podman-compose implements too.
OIDC_PORT         ?= 8081
OIDC_COMPOSE      ?= compose.dev.yaml
OIDC_CTL          ?= docker
OIDC_COMPOSE_CMD  ?= $(OIDC_CTL) compose

# an empty MODEL_HF_REVISION means "track the repo default branch"
MODEL_REV = $(if $(MODEL_HF_REVISION),$(MODEL_HF_REVISION),main)
MODEL_URL = https://huggingface.co/$(MODEL_HF_REPO)/resolve/$(MODEL_REV)/$(MODEL_HF_FILE)
MODEL_PATH = $(MODEL_DIR)/$(MODEL_HF_FILE)
DRAFT_REV = $(if $(DRAFT_HF_REVISION),$(DRAFT_HF_REVISION),main)
DRAFT_URL = https://huggingface.co/$(DRAFT_HF_REPO)/resolve/$(DRAFT_REV)/$(DRAFT_HF_FILE)
DRAFT_PATH = $(MODEL_DIR)/$(DRAFT_HF_FILE)

# Local overrides (LLAMA_SERVER, LLAMA_ENV, MODEL_FILE, …)
-include Makefile.local

# llama-server's --reasoning flag only takes on/off; LLM_REASONING itself
# also feeds the app env, which accepts true/false as well. Normalize here
# (after Makefile.local / env / command-line overrides are settled) so both
# spellings work everywhere; the app's config normalizes the same way.
LLM_REASONING_FLAG := $(if $(filter on true,$(LLM_REASONING)),on,$(if $(filter off false,$(LLM_REASONING)),off,invalid))

# llama-server binary: LLAMA_SERVER (env/Makefile.local) wins, else PATH.
# GPU support is auto-detected at launch via --list-devices: a CUDA/Vulkan/
# ROCm-capable build runs with GPU offload, a CPU-only build runs on CPU
# with a warning (never through Ollama). To opt into Ollama's vendored
# GPU-capable llama-server explicitly, create Makefile.local with:
#   LLAMA_SERVER = /usr/lib/ollama/llama-server
#   LLAMA_ENV = GGML_BACKEND_PATH=/usr/lib/ollama/cuda_v13/libggml-cuda.so \
#               LD_LIBRARY_PATH=/usr/lib/ollama/cuda_v13
LLAMA_SERVER ?= $(shell command -v llama-server 2>/dev/null)

# recipes use bash-only syntax (arrays, ${auth[@]}) — don't rely on /bin/sh
SHELL := /bin/bash
.SHELLFLAGS := -eu -o pipefail -c

.PHONY: help dev app model model-draft llm llm-kill stop llm-stop llm-status oidc oidc-teardown-legacy oidc-down oidc-stop oidc-status oidc-logs test check check-makefile format build start

help:
	@echo "Geldlage — make targets:"
	@echo "  make dev        llama-server + dev OIDC provider + dev app together (offers model download; Ctrl-C tears down what it started)"
	@echo "  make app        dev app only (llama-server + OIDC provider must already run)"
	@echo "  make oidc       start the dev OIDC provider (Authentik, :$(OIDC_PORT)) + provision the client"
	@echo "  make oidc-down  stop and remove the dev OIDC provider containers (config survives in a named volume)"
	@echo "  make oidc-stop  alias for oidc-down"
	@echo "  make oidc-status health check for the dev OIDC provider"
	@echo "  make oidc-logs  tail the dev OIDC provider logs"
	@echo "  make model      download the pinned model ($(MODEL_HF_FILE), ~$$(($(MODEL_SIZE) / 1000000000)) GB) — run once"
	@echo "  make model-draft download the MTP draft head ($(DRAFT_HF_FILE), ~$$(($(DRAFT_SIZE) / 1000000)) MB) — needed for speculative decoding"
	@echo "  make llm        start llama-server in the background (log: /tmp/llama-server.log)"
	@echo "                  speculative decoding: $(LLM_SPEC) (MTP head on CPU; LLM_DRAFT_MODEL= for a custom MODEL=, LLM_SPEC= to disable)"
	@echo "                  reasoning: on by default — disable with make llm LLM_REASONING=off (true/false also accepted)"
	@echo "  make stop       interactive teardown: llama-server + dev OIDC provider"
	@echo "  make llm-stop   llama-server-only teardown (no OIDC)"
	@echo "  make llm-status health + GPU usage check"
	@echo "  make test       run the vitest suite"
	@echo "  make check      typecheck + lint + prettier"
	@echo "  make format     prettier write"
	@echo "  make build      production build"
	@echo "  make start      run the production build"
	@echo ""
	@echo "Model source: $(MODEL_URL)"
	@echo "Model file:   $(MODEL_PATH)"
	@echo "Draft source: $(DRAFT_URL)"
	@echo "Draft file:   $(DRAFT_PATH)"
	@echo "Server binary: $(LLAMA_SERVER)"
	@echo "Custom model: make llm MODEL=/path/to/model.gguf"

# ── combined / app ───────────────────────────────────────────────────────────
# dev = llama-server (if not already running) + dev OIDC provider (if not
# already running) + foreground app. Anything this command started itself is
# torn down on exit (llama-server via pidfile, OIDC stack via `compose down`
# — containers removed, the authentik-db named volume keeps the provisioned
# client). Pre-existing llama-server or a pre-existing OIDC stack is left
# alone (tracked via marker files), so parallel sessions don't steal each
# other's services.
dev:
	@if ! curl -s -m 2 http://$(LLM_HOST):$(LLM_PORT)/health >/dev/null 2>&1; then \
		rm -f /tmp/llama-server.managed; \
		$(MAKE) --no-print-directory llm; \
		touch /tmp/llama-server.managed; \
	else \
		echo "llama-server already running on :$(LLM_PORT) (left running after exit)"; \
		$(reasoning_sync_note); \
		rm -f /tmp/llama-server.managed; \
	fi; \
	if curl -sf -m 2 http://localhost:$(OIDC_PORT)/-/health/ready/ >/dev/null 2>&1 || $(OIDC_COMPOSE_CMD) --env-file compose.dev.env -f $(OIDC_COMPOSE) ps --quiet 2>/dev/null | grep -q .; then \
		echo "dev OIDC provider already running on :$(OIDC_PORT) (left running after exit)"; \
		rm -f /tmp/geldlage-oidc.managed; \
	else \
		touch /tmp/geldlage-oidc.managed; \
	fi; \
	trap 'rc=$$?; \
		if [ -f /tmp/llama-server.managed ]; then \
			rm -f /tmp/llama-server.managed; \
			$(MAKE) --no-print-directory llm-kill || true; \
		fi; \
		if [ -f /tmp/geldlage-oidc.managed ]; then \
			rm -f /tmp/geldlage-oidc.managed; \
			$(MAKE) --no-print-directory oidc-down || true; \
		fi; \
		exit $$rc' EXIT INT TERM; \
	$(MAKE) --no-print-directory oidc; \
	if [ ! -d node_modules ]; then echo "installing dependencies…"; bun install; fi; \
	bun dev

app:
	@if [ ! -d node_modules ]; then echo "installing dependencies…"; bun install; fi; \
	$(MAKE) --no-print-directory oidc; \
	bun dev

# ── model management ────────────────────────────────────────────────────────
# Interactive offer used by `dev` and `llm`: when no model is configured,
# ask whether to run the (large) download now. Non-tty (CI/pipes) → fail
# fast with instructions instead.
define model_offer
	if [ ! -t 0 ]; then \
		echo "No model configured."; \
		echo "Run:  make model   (downloads $(MODEL_HF_REPO)/$(MODEL_HF_FILE), ~$$(($(MODEL_SIZE) / 1000000000)) GB)"; \
		echo "or:   make llm MODEL=/path/to/model.gguf"; \
		exit 1; \
	fi; \
	printf "No model configured (%s, ~%s GB).\n" "$(MODEL_PATH)" "$$(($(MODEL_SIZE) / 1000000000))"; \
	printf "Download now from Hugging Face (%s)? [y/N] " "$(MODEL_HF_REPO)"; \
	read -r answer; \
	case "$$answer" in \
		y|Y|yes|Yes|YES) $(MAKE) --no-print-directory model || exit 1; ;; \
		*) \
			echo "Aborted. Download later with:"; \
			echo "  make model"; \
			echo "or point at an existing GGUF:"; \
			echo "  make llm MODEL=/path/to/model.gguf"; \
			exit 1; ;; \
	esac
endef

# Interactive offer used by `llm`: speculative decoding defaults to on, but an
# install created before it existed (or one that downloaded only the target)
# has no MTP head yet. Offer the small download instead of silently starting
# without drafting. Non-tty (CI/pipes) skips the prompt; `llm` then notes the
# missing head and keeps going — drafting is an optimization, never required.
define model_draft_offer
	if [ -t 0 ]; then \
		printf "Speculative decoding is enabled but no draft head is configured.\n"; \
		printf "Download %s (%s, ~%s MB) now? [y/N] " "$(DRAFT_HF_REPO)" "$(DRAFT_HF_FILE)" "$$(($(DRAFT_SIZE) / 1000000))"; \
		read -r answer || answer=""; \
		case "$$answer" in \
			y|Y|yes|Yes|YES) $(MAKE) --no-print-directory model-draft || echo "download failed — continuing without speculative decoding" ;; \
		esac; \
	fi
endef

# Resolve the speculative-decoding flags used by `llm`. Runs in the recipe
# shell with `model` / `model_real` / `pinned_model_real` already set; defines
# `spec_args` (an array, empty when drafting is off or unsupported) and prints
# actionable notes when a head is requested but cannot be wired. Kept out of
# the `llm` recipe so that target stays readable.
define spec_args_block
	pinned_target=0; \
	if [ "$(MODEL_HF_REPO)" = "$(PINNED_MODEL_HF_REPO)" ] && [ "$(MODEL_HF_FILE)" = "$(PINNED_MODEL_HF_FILE)" ]; then pinned_target=1; fi; \
	pinned_draft=0; \
	if [ "$(DRAFT_HF_REPO)" = "$(PINNED_DRAFT_HF_REPO)" ] && [ "$(DRAFT_HF_FILE)" = "$(PINNED_DRAFT_HF_FILE)" ]; then pinned_draft=1; fi; \
	spec_supported=0; \
	if [ -n "$(LLM_SPEC)" ]; then \
		spec_help="$$($(LLAMA_ENV) $(LLAMA_SERVER) --help 2>&1 || true)"; \
		case "$$spec_help" in *'--spec-type'*) spec_supported=1 ;; esac; \
	fi; \
	if [ -n "$(LLM_SPEC)" ] && [ "$$spec_supported" = 0 ]; then \
		echo "note: $(LLAMA_SERVER) has no --spec-type support — starting without speculative decoding (upgrade llama.cpp or set LLM_SPEC=)"; \
	fi; \
	want_draft=0; \
	if [ "$$spec_supported" = 1 ]; then \
		case ",$(LLM_SPEC)," in *,draft-*) want_draft=1 ;; esac; \
	fi; \
	draft=""; \
	if [ "$$want_draft" = 1 ] && [ -n "$(LLM_DRAFT_MODEL)" ]; then \
		draft="$(LLM_DRAFT_MODEL)"; \
	elif [ "$$want_draft" = 1 ] && [ "$$model_real" = "$$pinned_model_real" ] && [ -f "$(DRAFT_FILE)" ] && [ -f "$$(cat $(DRAFT_FILE) 2>/dev/null)" ]; then \
		draft="$$(cat $(DRAFT_FILE))"; \
		if [ "$$pinned_target" = 0 ] && [ "$$pinned_draft" = 1 ]; then \
			echo "note: using draft head $$draft with a target that is not the pinned model — set LLM_DRAFT_MODEL= if it does not match"; \
		fi; \
	fi; \
	if [ "$$want_draft" = 1 ] && [ -z "$$draft" ] && [ -z "$(LLM_DRAFT_MODEL)" ] && [ "$$model_real" = "$$pinned_model_real" ]; then \
		$(model_draft_offer); \
		if [ -f "$(DRAFT_FILE)" ] && [ -f "$$(cat $(DRAFT_FILE) 2>/dev/null)" ]; then draft="$$(cat $(DRAFT_FILE))"; fi; \
	fi; \
	spec_args=(); \
	if [ "$$spec_supported" = 1 ]; then \
		case ",$(LLM_SPEC)," in \
			*,draft-*) \
				if [ -n "$$draft" ] && [ -f "$$draft" ]; then \
					spec_args=(--spec-type "$(LLM_SPEC)" --spec-draft-model "$$draft" --spec-draft-ngl "$(LLM_DRAFT_NGL)" --spec-draft-n-max "$(LLM_DRAFT_N_MAX)"); \
				elif [ -n "$(LLM_DRAFT_MODEL)" ]; then \
					echo "note: LLM_DRAFT_MODEL=$(LLM_DRAFT_MODEL): file not found — starting without speculative decoding"; \
				elif [ "$$pinned_target" = 1 ] && [ "$$model_real" = "$$pinned_model_real" ]; then \
					echo "note: LLM_SPEC=$(LLM_SPEC) but no draft head configured — run 'make model-draft'; starting without speculative decoding"; \
				else \
					echo "note: LLM_SPEC=$(LLM_SPEC) needs a head trained for this target — set LLM_DRAFT_MODEL=/path/to/matching-head.gguf, or LLM_SPEC=ngram-mod (no model needed); 'make model-draft' fetches the pinned head if it is compatible; starting without MTP drafting"; \
				fi ;; \
			*) spec_args=(--spec-type "$(LLM_SPEC)") ;; \
		esac; \
	fi
endef

# Hint for when llama-server is already running and `dev`/`llm` must leave
# it as-is: the running server's actual reasoning flags are unknowable from
# the outside, so compare what is visible — this invocation's
# LLM_REASONING / LLM_REASONING_BUDGET and the app env (.env) — and phrase
# the rest conditionally. The budget comparison is informational only: the
# client pins its per-request thinking cap to its own LLM_REASONING_BUDGET,
# so app traffic is safe regardless of what the running server was started
# with.
define reasoning_sync_note
	app_reasoning="$$(grep -oP '^LLM_REASONING=\K.*' .env 2>/dev/null || echo '')"; \
	app_reasoning_off=0; \
	case "$$app_reasoning" in false|off) app_reasoning_off=1 ;; esac; \
	app_budget="$$(grep -oP '^LLM_REASONING_BUDGET=\K[0-9]+' .env 2>/dev/null || echo '')"; \
	if [ -z "$$app_budget" ]; then app_budget=1024; fi; \
	if [ "$(LLM_REASONING_FLAG)" = "off" ]; then \
		echo "note: LLM_REASONING=off was not applied — the running llama-server keeps the reasoning flag it was started with; make llm-stop && make llm LLM_REASONING=off to switch, and set LLM_REASONING=false in the app env"; \
	elif [ "$$app_reasoning_off" -eq 1 ]; then \
		echo "WARNING: the app env (.env) sets LLM_REASONING=$$app_reasoning — if the running llama-server has reasoning on (the default), the client won't reserve thinking tokens and the JSON truncates"; \
	elif [ "$$app_budget" != "$(LLM_REASONING_BUDGET)" ]; then \
		echo "note: LLM_REASONING_BUDGET=$(LLM_REASONING_BUDGET) (this invocation) differs from the app env's LLM_REASONING_BUDGET=$$app_budget — app requests are safe either way (the client pins the server's per-request thinking cap to its own budget), but align them so the server flag stays a sensible fallback cap"; \
	fi
endef

# ── llama-server ────────────────────────────────────────────────────────────
llm:
	@if [ "$(LLM_REASONING_FLAG)" = "invalid" ]; then \
		echo "LLM_REASONING must be one of on/off/true/false (got '$(LLM_REASONING)') — 'auto' is not supported: the client cannot reserve thinking tokens for a maybe-thinking model"; \
		exit 1; \
	fi; \
	if ! [[ "$(LLM_REASONING_BUDGET)" =~ ^[0-9]+$$ ]]; then \
		echo "LLM_REASONING_BUDGET must be a non-negative integer (got '$(LLM_REASONING_BUDGET)') — -1 (llama-server's uncapped value) is unsupported: the client cannot reserve max_tokens for an unbounded trace"; \
		exit 1; \
	fi; \
	if [ "$(LLM_REASONING_FLAG)" = "on" ] && [ "$(LLM_REASONING_BUDGET)" = "0" ]; then \
		echo "LLM_REASONING_BUDGET=0 with LLM_REASONING=on is invalid: 0 ends thinking immediately (llama-server semantics) — use LLM_REASONING=off for no thinking; with reasoning on the budget must be >= 1"; \
		exit 1; \
	fi; \
	if curl -s -m 2 http://$(LLM_HOST):$(LLM_PORT)/health >/dev/null 2>&1; then \
		echo "llama-server already running on :$(LLM_PORT)"; \
		$(reasoning_sync_note); \
		rm -f /tmp/llama-server.pid /tmp/llama-server.managed; \
		exit 0; \
	fi; \
	rm -f /tmp/llama-server.pid /tmp/llama-server.managed; \
	if [ -n "$(MODEL)" ]; then model="$(MODEL)"; \
	elif [ -f "$(MODEL_FILE)" ] && [ -f "$$(cat $(MODEL_FILE) 2>/dev/null)" ]; then model=$$(cat $(MODEL_FILE)); \
	else model=""; fi; \
	if [ -z "$$model" ] || [ ! -f "$$model" ]; then \
		$(model_offer); \
		model="$$(cat $(MODEL_FILE) 2>/dev/null)"; \
	fi; \
	if [ -z "$$model" ] || [ ! -f "$$model" ]; then \
		echo "no usable model after setup — aborting (expected path recorded in $(MODEL_FILE))"; \
		exit 1; \
	fi; \
	model_real="$$(readlink -f "$$model" 2>/dev/null || echo "$$model")"; \
	pinned_model_real="$$(readlink -f "$(MODEL_PATH)" 2>/dev/null || echo "$(MODEL_PATH)")"; \
	if [ -z "$(LLAMA_SERVER)" ]; then \
		echo "llama-server not found on PATH."; \
		echo "Install llama.cpp (CUDA build for GPU) or set LLAMA_SERVER=/path/to/llama-server"; \
		exit 1; \
	fi; \
	$(spec_args_block); \
	thread_args=""; \
	if [ -n "$(LLM_THREADS)" ]; then thread_args="-t $(LLM_THREADS)"; fi; \
	if [ -n "$(LLM_THREADS_BATCH)" ]; then thread_args="$$thread_args -tb $(LLM_THREADS_BATCH)"; fi; \
	if $(LLAMA_ENV) $(LLAMA_SERVER) --list-devices 2>/dev/null | grep -qE "CUDA0|Vulkan0|ROCm|SYCL0"; then \
		gpu_args="-ngl auto --fit on"; \
		echo "GPU detected — starting with GPU offload"; \
	else \
		gpu_args="-ngl 0"; \
		echo "WARNING: no GPU support in $(LLAMA_SERVER) — running CPU-only (slow)."; \
		if [ -x /usr/lib/ollama/llama-server ] && [ -f /usr/lib/ollama/cuda_v13/libggml-cuda.so ]; then \
			echo "hint: a GPU-capable llama-server exists (shipped by Ollama). To opt in explicitly, create Makefile.local:"; \
			echo "  LLAMA_SERVER = /usr/lib/ollama/llama-server"; \
			echo "  LLAMA_ENV = GGML_BACKEND_PATH=/usr/lib/ollama/cuda_v13/libggml-cuda.so LD_LIBRARY_PATH=/usr/lib/ollama/cuda_v13"; \
		fi; \
	fi; \
	app_reasoning="$$(grep -oP '^LLM_REASONING=\K.*' .env 2>/dev/null || echo '')"; \
	app_reasoning_off=0; \
	case "$$app_reasoning" in false|off) app_reasoning_off=1 ;; esac; \
	app_budget="$$(grep -oP '^LLM_REASONING_BUDGET=\K[0-9]+' .env 2>/dev/null || echo '')"; \
	if [ -z "$$app_budget" ]; then app_budget=1024; fi; \
	if [ "$(LLM_REASONING_FLAG)" = "on" ] && [ "$$app_reasoning_off" -eq 1 ]; then \
		echo "WARNING: server starts with reasoning on but the app env (.env) sets LLM_REASONING=$$app_reasoning — the client won't reserve LLM_REASONING_BUDGET thinking tokens and the JSON truncates"; \
	elif [ "$(LLM_REASONING_FLAG)" = "off" ] && [ "$$app_reasoning_off" -eq 0 ]; then \
		echo "reasoning off — set LLM_REASONING=false in the app env too (.env); both sides default to reasoning on"; \
	elif [ "$(LLM_REASONING_FLAG)" = "on" ] && [ "$$app_budget" != "$(LLM_REASONING_BUDGET)" ]; then \
		echo "note: server starts with --reasoning-budget $(LLM_REASONING_BUDGET) but the app env (.env) reserves LLM_REASONING_BUDGET=$$app_budget — app requests are safe either way (the client pins the server's per-request thinking cap to its own budget), but align them so the server flag stays a sensible fallback cap"; \
	fi; \
	echo "Starting llama-server ($$model) on :$(LLM_PORT)…"; \
	reasoning_args="--reasoning $(LLM_REASONING_FLAG)"; \
	if [ "$(LLM_REASONING_FLAG)" = "on" ]; then \
		reasoning_args="$$reasoning_args --reasoning-budget $(LLM_REASONING_BUDGET)"; \
	fi; \
	$(LLAMA_ENV) nohup $(LLAMA_SERVER) -m "$$model" -c $(LLM_CTX) -np 1 $$thread_args -fa on -ctk q8_0 -ctv q8_0 $$gpu_args $${spec_args[@]+"$${spec_args[@]}"} $$reasoning_args --host $(LLM_HOST) --port $(LLM_PORT) --no-webui > /tmp/llama-server.log 2>&1 & \
	pid=$$!; \
	echo "pid $$pid — log: /tmp/llama-server.log"; \
	echo $$pid > /tmp/llama-server.pid; \
	$(MAKE) --no-print-directory llm-wait

# Download the pinned model from Hugging Face (resumable; no Ollama).
model:
	@if [ -n "$(MODEL)" ]; then \
		if [ ! -f "$(MODEL)" ]; then echo "MODEL=$(MODEL): file not found"; exit 1; fi; \
		readlink -f "$(MODEL)" > $(MODEL_FILE); \
		echo "Model set: $$(cat $(MODEL_FILE))"; \
		exit 0; \
	fi; \
	if [ -f "$(MODEL_FILE)" ] && [ -f "$$(cat $(MODEL_FILE))" ]; then \
		echo "Model already configured: $$(cat $(MODEL_FILE))"; \
		exit 0; \
	fi; \
	mkdir -p $(MODEL_DIR); \
	url="$(MODEL_URL)"; \
	if [ -n "$${HF_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $$HF_TOKEN"); \
	else auth=(); fi; \
	echo "Downloading $(MODEL_HF_REPO)/$(MODEL_HF_FILE) (~$$(($(MODEL_SIZE) / 1000000000)) GB)…"; \
	echo "  $$url"; \
	curl -L -C - --fail --progress-bar $${auth[@]+"$${auth[@]}"} -o "$(MODEL_PATH).part" "$$url" || { \
		echo "download failed (resumable — re-run 'make model' to continue)"; exit 1; }; \
	if [ "$$(stat -c %s "$(MODEL_PATH).part")" -lt 1000000000 ]; then \
		echo "downloaded file suspiciously small — aborting"; exit 1; \
	fi; \
	if [ "$$(head -c 4 "$(MODEL_PATH).part")" != "GGUF" ]; then \
		echo "downloaded file is not a GGUF — aborting"; exit 1; \
	fi; \
	mv "$(MODEL_PATH).part" "$(MODEL_PATH)"; \
	readlink -f "$(MODEL_PATH)" > $(MODEL_FILE); \
	echo "Model ready: $$(cat $(MODEL_FILE)) (recorded in $(MODEL_FILE))"
	@case ",$(LLM_SPEC)," in \
		*,draft-*) \
			if [ -n "$(MODEL)" ]; then \
				echo "note: MODEL=$(MODEL) is a custom target — the pinned MTP head is not downloaded; set LLM_DRAFT_MODEL=/path/to/matching-head.gguf or LLM_SPEC=ngram-mod"; \
			elif [ -n "$(LLM_DRAFT_MODEL)" ]; then \
				echo "note: LLM_DRAFT_MODEL=$(LLM_DRAFT_MODEL) is set — not downloading the pinned MTP head"; \
			elif [ "$(MODEL_HF_REPO)" != "$(PINNED_MODEL_HF_REPO)" ] || [ "$(MODEL_HF_FILE)" != "$(PINNED_MODEL_HF_FILE)" ]; then \
				echo "note: speculative decoding uses the pinned MTP head ($(PINNED_MODEL_HF_REPO)/$(PINNED_MODEL_HF_FILE)), target is $(MODEL_HF_REPO)/$(MODEL_HF_FILE) — run 'make model-draft' if that head is compatible, or set DRAFT_HF_REPO/DRAFT_HF_FILE"; \
			elif [ -f "$(MODEL_FILE)" ] && [ "$$(readlink -f "$$(cat $(MODEL_FILE))" 2>/dev/null || echo '')" != "$$(readlink -f "$(MODEL_PATH)" 2>/dev/null || echo '')" ]; then \
				echo "note: configured model is not the pinned download — not fetching the pinned MTP head; set LLM_DRAFT_MODEL=/path/to/matching-head.gguf or LLM_SPEC=ngram-mod"; \
			else \
				$(MAKE) --no-print-directory model-draft; \
			fi ;; \
	esac

# Download the MTP draft head (same pinned repo/revision as the target).
# For another model's head, override DRAFT_HF_REPO / DRAFT_HF_FILE; the
# revision then defaults to that repo's default branch (pass
# DRAFT_HF_REVISION=<sha> to pin it).
model-draft:
	@if [ -f "$(DRAFT_FILE)" ] && [ -f "$$(cat $(DRAFT_FILE))" ]; then \
		echo "MTP head already configured: $$(cat $(DRAFT_FILE))"; \
		exit 0; \
	fi; \
	mkdir -p $(MODEL_DIR); \
	url="$(DRAFT_URL)"; \
	if [ -n "$${HF_TOKEN:-}" ]; then auth=(-H "Authorization: Bearer $$HF_TOKEN"); \
	else auth=(); fi; \
	echo "Downloading $(DRAFT_HF_REPO)/$(DRAFT_HF_FILE) (~$$(($(DRAFT_SIZE) / 1000000)) MB)…"; \
	echo "  $$url"; \
	curl -L -C - --fail --progress-bar $${auth[@]+"$${auth[@]}"} -o "$(DRAFT_PATH).part" "$$url" || { \
		echo "download failed (resumable — re-run 'make model-draft' to continue)"; exit 1; }; \
	if [ "$$(stat -c %s "$(DRAFT_PATH).part")" -lt 100000000 ]; then \
		echo "downloaded file suspiciously small — aborting"; exit 1; \
	fi; \
	if [ "$$(head -c 4 "$(DRAFT_PATH).part")" != "GGUF" ]; then \
		echo "downloaded file is not a GGUF — aborting"; exit 1; \
	fi; \
	mv "$(DRAFT_PATH).part" "$(DRAFT_PATH)"; \
	readlink -f "$(DRAFT_PATH)" > $(DRAFT_FILE); \
	echo "MTP head ready: $$(cat $(DRAFT_FILE)) (recorded in $(DRAFT_FILE))"

llm-wait:
	@echo -n "waiting for llama-server"; \
	for i in $$(seq 1 120); do \
		if curl -s -m 2 http://$(LLM_HOST):$(LLM_PORT)/health 2>/dev/null | grep -q ok; then \
			echo " ready"; exit 0; \
		fi; \
		pid=$$(cat /tmp/llama-server.pid 2>/dev/null || echo ""); \
		if [ -n "$$pid" ] && [ $$i -gt 3 ] && ! kill -0 $$pid 2>/dev/null; then \
			echo; echo "llama-server failed to start — last log lines:"; \
			tail -5 /tmp/llama-server.log | strings; exit 1; \
		fi; \
		printf "."; sleep 2; \
	done; \
	echo; echo "timeout waiting for llama-server — see /tmp/llama-server.log"; exit 1

# Pidfile-targeted llama-server teardown, no health-check verdict and no
# OIDC coupling: used by the `dev` trap (only after `dev` started
# llama-server itself) and by `stop`. A failed health check never aborts
# callers — `stop` reports leftovers; `dev`'s trap just reaps the pidfile.
llm-kill:
	@if [ -s /tmp/llama-server.pid ]; then \
		kill -9 $$(cat /tmp/llama-server.pid) 2>/dev/null || true; \
	fi; \
	rm -f /tmp/llama-server.pid /tmp/llama-server.managed; \
	sleep 1

# Interactive teardown: llama-server (pidfile-targeted) + the dev OIDC
# provider containers. Only llama-server processes this project started are
# touched; the health check reports leftovers without failing the target.
stop:
	@$(MAKE) --no-print-directory llm-kill; \
	if curl -s -m 2 http://$(LLM_HOST):$(LLM_PORT)/health >/dev/null 2>&1; then \
		echo "llama-server still running on :$(LLM_PORT) — kill it manually"; \
	else \
		echo "stopped"; \
	fi; \
	$(MAKE) --no-print-directory oidc-down

# llama-server-only teardown (no OIDC coupling): pidfile-targeted kill plus
# the same health-check report as `stop`. `stop` also removes the dev OIDC
# containers; use this when only llama-server should be restarted.
llm-stop:
	@$(MAKE) --no-print-directory llm-kill; \
	if curl -s -m 2 http://$(LLM_HOST):$(LLM_PORT)/health >/dev/null 2>&1; then \
		echo "llama-server still running on :$(LLM_PORT) — kill it manually"; \
	else \
		echo "stopped"; \
	fi

llm-status:
	@curl -s -m 3 http://$(LLM_HOST):$(LLM_PORT)/health && echo " (llama-server ok)" || echo "llama-server unreachable"
	@nvidia-smi --query-compute-apps=pid,used_memory --format=csv,noheader 2>/dev/null || true

# ── dev OIDC provider (Authentik) ───────────────────────────────────────────
# Starts the compose.dev.yaml stack when :$(OIDC_PORT) is not ready yet,
# waits for first-boot migrations, then idempotently provisions the
# geldlage client (scripts/dev-oidc-provision.ts). OIDC_ISSUER_URL /
# OIDC_CLIENT_* in .env must match the values baked in there.
#
# One-time pre-rebrand cleanup: the compose project was renamed
# (dkb-analytics-dev-oidc → geldlage-dev-oidc), and a still-running old
# stack would keep holding :$(OIDC_PORT), making the health check below
# skip starting the renamed stack and silently provision into the old
# project's Authentik. `oidc-teardown-legacy` removes it (no-op when
# absent, exits 0); the orphaned dkb-analytics-dev-oidc_authentik-db
# volume is kept — docker volume rm by hand if you want it gone.
#
# Credentials: compose.dev.yaml reads them from compose.dev.env (gitignored,
# dockerignored). On first run a copy of compose.dev.env.example is created;
# edit it to change any password. The stack is bound to 127.0.0.1 — it must
# never be reachable from other network hosts.
oidc-teardown-legacy:
	@if $(OIDC_CTL) ps -a --filter label=com.docker.compose.project=dkb-analytics-dev-oidc --quiet | grep -q .; then \
		echo "removing pre-rebrand dev OIDC stack (dkb-analytics-dev-oidc)…"; \
		$(OIDC_COMPOSE_CMD) -p dkb-analytics-dev-oidc down; \
	fi

oidc: oidc-teardown-legacy
	@if [ ! -f compose.dev.env ]; then \
		cp compose.dev.env.example compose.dev.env; \
		echo "created compose.dev.env from compose.dev.env.example — edit it to set your dev IdP passwords"; \
	fi; \
	if curl -s -m 2 http://localhost:$(OIDC_PORT)/-/health/ready/ >/dev/null 2>&1; then \
		echo "dev OIDC provider already running on :$(OIDC_PORT)"; \
	else \
		if ! $(OIDC_CTL) info >/dev/null 2>&1; then \
			echo "container engine '$(OIDC_CTL)' is not usable — for docker: systemctl start docker; for rootless podman: check 'podman info'"; \
			exit 1; \
		fi; \
		echo "starting dev OIDC provider (Authentik) on :$(OIDC_PORT)…"; \
		$(OIDC_COMPOSE_CMD) --env-file compose.dev.env -f $(OIDC_COMPOSE) up -d --quiet-pull || exit 1; \
	fi; \
	$(MAKE) --no-print-directory oidc-wait; \
	AUTHENTIK_BOOTSTRAP_TOKEN="$$(sed -n 's/^AUTHENTIK_BOOTSTRAP_TOKEN=//p' compose.dev.env)" bun scripts/dev-oidc-provision.ts; \
	issuer="$$(grep -oP '^OIDC_ISSUER_URL=\K.*' .env 2>/dev/null || echo http://localhost:$(OIDC_PORT)/application/o/geldlage/)"; \
	if curl -sf -m 5 "$${issuer}.well-known/openid-configuration" >/dev/null 2>&1; then \
		echo "OIDC discovery ready: $$issuer"; \
	else \
		echo "WARNING: OIDC discovery not reachable at $${issuer}.well-known/openid-configuration"; \
		exit 1; \
	fi

# Polls /-/health/ready/ (200 when ready) while first-boot migrations run
# (can take a minute on the very first start). OIDC discovery is confirmed
# by the `oidc` target after provisioning.
oidc-wait:
	@echo -n "waiting for dev OIDC provider"; \
	for i in $$(seq 1 60); do \
		if curl -sf -m 2 http://localhost:$(OIDC_PORT)/-/health/ready/ >/dev/null 2>&1; then \
			echo " ready"; \
			break; \
		fi; \
		printf "."; sleep 2; \
	done; \
	if ! curl -sf -m 2 http://localhost:$(OIDC_PORT)/-/health/ready/ >/dev/null 2>&1; then \
		echo; echo "timeout waiting for the dev OIDC provider — see: make oidc-logs"; exit 1; \
	fi

# compose `down` (not `down -v`): containers are removed, but the
# authentik-db named volume keeps the provisioned geldlage client and
# bootstrap state, so the next `make oidc` re-creates and re-provisions from
# the current compose.dev.env instead of serving stale volume state.
oidc-down:
	@if [ ! -f compose.dev.env ]; then cp compose.dev.env.example compose.dev.env; fi; \
	if $(OIDC_COMPOSE_CMD) --env-file compose.dev.env -f $(OIDC_COMPOSE) ps --quiet 2>/dev/null | grep -q .; then \
		echo "stopping and removing dev OIDC provider containers (volume kept)…"; \
		$(OIDC_COMPOSE_CMD) --env-file compose.dev.env -f $(OIDC_COMPOSE) down; \
	else \
		echo "dev OIDC provider not running"; \
	fi

oidc-stop: oidc-down

oidc-status:
	@curl -sf -m 3 http://localhost:$(OIDC_PORT)/-/health/ready/ >/dev/null 2>&1 \
		&& echo "dev OIDC provider ok on :$(OIDC_PORT)" \
		|| echo "dev OIDC provider unreachable on :$(OIDC_PORT)"

oidc-logs:
	@if [ ! -f compose.dev.env ]; then cp compose.dev.env.example compose.dev.env; fi; \
	$(OIDC_COMPOSE_CMD) --env-file compose.dev.env -f $(OIDC_COMPOSE) logs -f --tail=50

# ── quality gates ────────────────────────────────────────────────────────────
test:
	bunx vitest run

check:
	bun run typecheck
	bun run lint
	bun run format:check

# Parse the model/LLM recipes without running them (CI has no llama-server or
# model). `make -n` still executes logical lines that contain `$(MAKE)`, so
# recursive calls are replaced with `true` first; bash's parser then catches
# broken quoting/continuations that make's own dry run would not.
check-makefile:
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
	sed 's/\$$(MAKE)/true/g' Makefile > "$$tmp"; \
	$(MAKE) --no-print-directory -f "$$tmp" help > /dev/null; \
	for target in model model-draft llm; do \
		$(MAKE) --no-print-directory -f "$$tmp" -n "$$target" \
			MODEL=/tmp/geldlage-check-model.gguf \
			LLAMA_SERVER=/bin/true LLAMA_ENV= LLM_SPEC=draft-mtp,ngram-mod \
			| bash -n || { echo "$$target: recipe is not valid bash"; exit 1; }; \
	done; \
	echo "Makefile recipes parse: model, model-draft, llm"

format:
	bun run format

build:
	bun run build

start:
	bun run start
