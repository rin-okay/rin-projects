/* Loaded only through the companion. Forge's usual frontend still owns the controls. */
(() => {
    const prefix = "/_forge_mobile";
    const request = window.fetch.bind(window);
    const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    // Installed before Gradio initializes, and only in the 7862 response.
    // Informational alerts must never pause queue/reconnect or resize handlers.
    let noticeTimer;
    function nonblockingNotice(message) {
        console.warn("Forge notice:", message);
        if (window.MobileWorkspaceHost) {
            window.MobileWorkspaceHost.notify(String(message ?? ""));
            return;
        }
        if (!document.body) {
            document.addEventListener("DOMContentLoaded", () => nonblockingNotice(message), { once: true });
            return;
        }
        let status = document.getElementById("mobile-warning-status");
        if (!status) {
            status = document.createElement("div");
            status.id = "mobile-warning-status";
            status.setAttribute("role", "status");
            status.style.cssText = "position:fixed;bottom:40px;left:12px;right:12px;z-index:12000;" +
                "padding:10px;background:#211823;color:#f4eaf2;pointer-events:none";
            document.body.append(status);
        }
        status.textContent = String(message ?? "");
        status.hidden = false;
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { status.hidden = true; }, 5000);
    }
    window.alert = nonblockingNotice;
    const nativeConfirm = window.confirm.bind(window);
    window.confirm = message => {
        const warning = String(message ?? "");
        // A compatibility warning is not a delete/overwrite decision. Allow
        // the requested navigation to proceed without opening a modal dialog.
        if (/mobile/i.test(warning) && /break|chang|switch|window|resiz|screen|reload|leave|navigat/i.test(warning)) {
            nonblockingNotice(warning);
            return true;
        }
        return nativeConfirm(message);
    };
    // Forge's confirm_leave is a browser-level warning, separate from alerts.
    // pagehide still flushes settings/fields; generation remains owned by PC.
    window.addEventListener("beforeunload", event => event.stopImmediatePropagation(), { capture: true });

    const mobileOpen = () => document.getElementById("mobile-overlay")?.hidden === false;
    const promptValue = id => document.getElementById(id)?.querySelector("textarea")?.value;

    // The editor is the source of truth even if Forge is still debouncing input.
    window.forgeMobileReadPrompts = (args, slots) => {
        if (!mobileOpen()) return;
        for (const [position, id] of slots) {
            const value = promptValue(id);
            if (value !== undefined) args[position] = value;
        }
    };

    // Forge's txt2img accordion mirrors a hidden Gradio checkbox. Read
    // the visible switch first, including an explicit unchecked value.
    window.forgeMobileReadHiresToggle = (args, [position, id, visibleId]) => {
        const visible = visibleId && document.getElementById(visibleId);
        const checkbox = visible || document.getElementById(id)?.querySelector('input[type="checkbox"]');
        if (checkbox) args[position] = checkbox.checked;
    };

    // ForgeCanvas writes the image into a hidden LogicalImage textbox.
    // Read it directly so Generate uses the current image even if Gradio
    // has not applied the latest input event to its component props yet.
    window.forgeMobileReadImg2imgCanvas = (args, slots) => {
        for (const [position, id, role] of slots) {
            const input = document.querySelector(`#${id}.${role} textarea`);
            if (input) args[position] = input.value;
        }
        if (typeof get_tab_index === "function" && document.getElementById("mode_img2img")) {
            const mode = get_tab_index("mode_img2img");
            if (Number.isInteger(mode) && mode >= 0) args[1] = mode;
        }
    };

    // Forge invokes its hidden token buttons after a typing pause. Leave
    // native token counting available whenever the mobile workspace is closed.
    document.addEventListener("click", event => {
        if (mobileOpen() && event.target.closest?.(
            "#txt2img_token_button, #txt2img_negative_token_button, #img2img_token_button, #img2img_negative_token_button"
        )) event.stopImmediatePropagation();
    }, true);

    window.forgeMobilePrepareImg2imgHires = data => {
        if (!mobileOpen()) return;
        const prompts = ["img2img_prompt", "img2img_neg_prompt"].map(id =>
            promptValue(id) ?? "");
        data.push({ forge_mobile_img2img_prompts: prompts });
        const button = document.getElementById("img2img_hires_fix_manual_button");
        if (button?.getAttribute("aria-busy") === "true") {
            button.disabled = false;
            button.removeAttribute("aria-busy");
        }
    };

    const pendingFields = new Map();
    let fieldTimer;
    let fieldSave = Promise.resolve();
    let fieldFingerprint;

    function flushFields() {
        clearTimeout(fieldTimer);
        const updates = Object.fromEntries(pendingFields);
        pendingFields.clear();
        if (!Object.keys(updates).length) return fieldSave;
        fieldSave = fieldSave.catch(() => {}).then(async () => {
            try {
                const body = JSON.stringify({ fingerprint: fieldFingerprint, updates });
                const response = await request(prefix + "/fields", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body,
                    // Canvas data URLs easily exceed the browser's keepalive quota.
                    keepalive: body.length <= 60 * 1024 && new TextEncoder().encode(body).byteLength <= 60 * 1024
                });
                if (!response.ok) throw new Error("Could not save Forge controls");
            } catch (error) {
                for (const [key, value] of Object.entries(updates)) {
                    if (!pendingFields.has(key)) pendingFields.set(key, value);
                }
                fieldTimer = setTimeout(() => flushFields().catch(console.warn), 1500);
                throw error;
            }
        });
        return fieldSave;
    }

    window.forgeMobileSaveField = (component, fingerprint, value) => {
        fieldFingerprint = fingerprint;
        pendingFields.set(String(component), value);
        clearTimeout(fieldTimer);
        fieldTimer = setTimeout(() => flushFields().catch(console.warn), 180);
        return [];
    };
    window.addEventListener("pagehide", () => flushFields().catch(console.warn));
    window.addEventListener("online", () => flushFields().catch(console.warn));
    window.forgeMobileFlushFields = flushFields;

    // Job status uses its own stream, independent of Gradio applying outputs.
    const localJobs = new Map();
    let jobs = [];
    let jobsConnected = false;
    let jobSource;
    let lastSubmissionError = "";
    const jobMode = kind => ["submit_img2img", "i2iHiresPrepare"].includes(kind) ? "img2img" : "txt2img";

    window.forgeMobileJobs = {
        status(mode) {
            const running = jobs.find(job => job.status === "running" && jobMode(job.kind) === mode);
            if (running) {
                return jobsConnected && jobs.find(job => job.status === "running") === running
                    && jobs.filter(job => job.status === "running").length === 1 ? "running" : "working";
            }
            if (jobs.some(job => job.status === "queued" && jobMode(job.kind) === mode)) return "queued";
            const local = localJobs.get(mode);
            return local?.accepted ? "queued" : local ? "sending" : "idle";
        },
        snapshot: () => ({
            jobs, connected: jobsConnected, error: lastSubmissionError,
            pending: [...localJobs.entries()].filter(([, entry]) => !entry.task || !jobs.some(job => job.task_id === entry.task))
                .map(([mode, entry]) => ({mode, status: entry.accepted ? "queued" : "sending"})),
        }),
    };

    function publishJobs() {
        window.dispatchEvent(new Event("forge-mobile-jobs"));
    }

    function clearSubmission(mode, entry) {
        if (localJobs.get(mode) !== entry) return;
        clearTimeout(entry.timer);
        localJobs.delete(mode);
    }

    function startSubmission(mode) {
        const entry = {};
        localJobs.set(mode, entry);
        lastSubmissionError = "";
        entry.timer = setTimeout(() => {
            clearSubmission(mode, entry);
            lastSubmissionError = "Forge did not start submitting the request.";
            publishJobs();
        }, 12000);
        publishJobs();
        return entry;
    }

    document.addEventListener("click", event => {
        if (!mobileOpen()) return;
        const button = event.target.closest?.("#txt2img_generate, #img2img_generate");
        if (!button) return;
        const mode = button.id.split("_")[0];
        if (window.forgeMobileJobs.status(mode) !== "idle") {
            event.stopImmediatePropagation();
            event.preventDefault();
            return;
        }
        startSubmission(mode);
    }, true);

    function connectJobs() {
        jobSource?.close();
        jobSource = null;
        jobsConnected = false;
        if (document.hidden) {
            updateGenerationProgress(null);
            return;
        }
        const source = new EventSource(prefix + "/jobs?sync=1");
        jobSource = source;
        source.onmessage = event => {
            if (jobSource !== source) return;
            const snapshot = JSON.parse(event.data);
            const next = snapshot.jobs;
            if (!Array.isArray(next)) return;
            jobs = next;
            jobsConnected = true;
            renderJobStatus(jobs);
            if (snapshot.revision !== revision) schedulePull();
            for (const [mode, entry] of localJobs) {
                if (jobs.some(job => job.task_id === entry.task)) clearSubmission(mode, entry);
            }
            publishJobs();
        };
        source.onerror = () => {
            if (jobSource !== source) return;
            updateGenerationProgress(null);
            jobsConnected = false;
            publishJobs();
        };
    }

    document.addEventListener("forge-mobile-ready", () => {
        connectJobs();
        document.addEventListener("visibilitychange", connectJobs);
        window.addEventListener("pageshow", () => { if (!jobSource) connectJobs(); });
        window.addEventListener("online", connectJobs);
        window.addEventListener("pagehide", () => {
            updateGenerationProgress(null);
            jobSource?.close();
            jobSource = null;
            jobsConnected = false;
        });
    }, { once: true });

    // Keep one readable stream alive for Gradio through a temporary phone disconnect.
    // Gradio 4.40 can otherwise resubmit a generation on its mobile error path.
    window.fetch = async (input, options) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin !== location.origin) return request(input, options);
        if (url.pathname === "/queue/join" && typeof options?.body === "string") {
            let task, kind;
            try {
                const payload = JSON.parse(options.body);
                task = payload.data?.[0];
                kind = window.forgeMobileJobKinds?.[payload.fn_index];
            } catch { /* ordinary request */ }
            if (typeof task === "string" && /^task\([\w-]+\)$/.test(task)) {
                const mode = jobMode(kind);
                let entry;
                if (kind) {
                    const existing = localJobs.get(mode);
                    if (!existing || !existing.task) {
                        entry = existing || startSubmission(mode);
                        clearTimeout(entry.timer);
                        entry.task = task;
                    }
                }
                try {
                    await flushFields().catch(console.warn);
                    const response = await request(input, options).catch(async error => {
                        if (options.signal?.aborted) throw error;
                        await pause(500);
                        return request(input, options);
                    });
                    if (entry && localJobs.get(mode) === entry) {
                        if (!response.ok) {
                            clearSubmission(mode, entry);
                            lastSubmissionError = "Forge rejected the request (HTTP " + response.status + ").";
                        } else {
                            entry.accepted = true;
                            entry.timer = setTimeout(() => {
                                clearSubmission(mode, entry);
                                lastSubmissionError = "Forge accepted the request, but its status is unavailable.";
                                publishJobs();
                            }, 15000);
                        }
                        publishJobs();
                    }
                    return response;
                } catch (error) {
                    if (entry && localJobs.get(mode) === entry) {
                        clearSubmission(mode, entry);
                        if (!options.signal?.aborted) lastSubmissionError = "Submission unconfirmed. Check the queue before retrying.";
                        publishJobs();
                    }
                    throw error;
                }
            }
            await flushFields().catch(console.warn);
        }
        if (url.pathname !== "/queue/data" || !url.searchParams.has("session_hash")) {
            return request(input, options);
        }

        const abort = new AbortController();
        if (options?.signal?.aborted) abort.abort();
        else options?.signal?.addEventListener("abort", () => abort.abort(), { once: true });
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
            async start(controller) {
                let cursor = "";
                while (!abort.signal.aborted) {
                    if (cursor) url.searchParams.set("__fm_after", cursor);
                    let reader;
                    try {
                        const response = await request(url, { ...options, signal: abort.signal });
                        if (!response.ok) {
                            if (response.status === 401 || response.status === 403) {
                                controller.error(new Error("Forge Mobile could not open the queue stream"));
                                return;
                            }
                            throw new Error("Queue stream unavailable");
                        }
                        reader = response.body.getReader();
                        const decoder = new TextDecoder();
                        let pending = "";
                        while (!abort.signal.aborted) {
                            const { done, value } = await reader.read();
                            if (done) break;
                            pending += decoder.decode(value, { stream: true });
                            let end;
                            while ((end = pending.indexOf("\n\n")) !== -1) {
                                const frame = pending.slice(0, end);
                                pending = pending.slice(end + 2);
                                const id = frame.match(/^id: (\d+)/)?.[1];
                                const data = frame.split("\n").find((line) => line.startsWith("data: "));
                                if (!data) continue;
                                if (id) cursor = id;
                                controller.enqueue(encoder.encode(data + "\n\n"));
                                const message = JSON.parse(data.slice(6));
                                // The opt-in logger observes timings without changing the queue.
                                try {
                                    window.ForgeMobileTrace?.queueMessage?.(message.msg, message.event_id, message.success);
                                } catch { /* diagnostics only */ }
                                if (message.msg === "close_stream") {
                                    controller.close();
                                    return;
                                }
                            }
                        }
                    } catch {
                        // The PC still owns the job. Wait for the phone's network to return.
                    } finally {
                        if (reader) {
                            reader.cancel().catch(() => {});
                            reader.releaseLock();
                        }
                    }
                    if (!abort.signal.aborted) await pause(750);
                }
                try { controller.close(); } catch { /* caller already cancelled */ }
            },
            cancel() {
                abort.abort();
            }
        });
        return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
    };

    let revision = window.forgeMobileRevision;
    let busy = false;
    let status;
    let lastError = null;
    let savedResults = {};
    let initialized = false;
    let progressTask = null;
    let progressRequest = null;

    function showStatus(message, generating = false) {
        if (!status) {
            status = document.createElement("div");
            status.id = "forge-mobile-status";
            status.setAttribute("role", "status");
            status.style.cssText = "position:fixed;bottom:12px;left:12px;right:12px;z-index:10000;" +
                "margin:auto;width:max-content;max-width:calc(100vw - 24px);padding:8px 13px;" +
                "background:#272331;color:#fff;border-radius:9px;font:13px system-ui;pointer-events:none";
            document.body.append(status);
        }
        status.toggleAttribute("data-generation", generating);
        status.textContent = message;
        status.hidden = !message;
    }

    function renderJobStatus(list) {
        const ordered = list.slice().reverse();
        const job = ordered.find((item) => item.status === "running") || ordered.find((item) => item.status === "queued");
        const latest = list.at(-1);
        updateGenerationProgress(job);
        if (job) {
            showStatus(job.status === "running" ? "Generating on the PC…" : "Queued on the PC…", job.status === "running");
        } else if (latest?.status === "failed" && lastError !== latest.task_id) {
            lastError = latest.task_id;
            showStatus("Forge did not complete the last job");
            setTimeout(() => { if (!busy && status?.textContent === "Forge did not complete the last job") showStatus(""); }, 5000);
        } else if (latest?.status !== "failed") {
            showStatus("");
        }
    }

    let progressTimer;
    function updateGenerationProgress(job) {
        clearTimeout(progressTimer);
        if (document.hidden) job = null;
        const bar = document.getElementById("mobile-generation-progress");
        const task = job?.status === "running" ? job.task_id : null;
        const changed = task !== progressTask;
        if (changed) {
            progressRequest?.abort();
            progressRequest = null;
            progressTask = task;
        }
        if (!bar) return;
        bar.hidden = !task;
        if (changed || !task) bar.removeAttribute("value");
        if (!task || progressRequest) return;

        const controller = new AbortController();
        progressRequest = controller;
        const timeout = setTimeout(() => controller.abort(), 3500);
        request("/internal/progress", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ id_task: task, live_preview: false }),
            cache: "no-store",
            signal: controller.signal
        }).then(async response => {
            if (!response.ok) return;
            const progress = await response.json();
            if (progressRequest !== controller) return;
            if (progress.active && Number.isFinite(progress.progress)) {
                bar.value = Math.max(0, Math.min(1, progress.progress));
            }
            else bar.removeAttribute("value");
        }).catch(() => {}).finally(() => {
            clearTimeout(timeout);
            if (progressRequest === controller) {
                progressRequest = null;
                if (task === progressTask && !document.hidden)
                    progressTimer = setTimeout(() => updateGenerationProgress(job), 1800);
            }
        });
    }

    let triggerPull, pullTimer, pendingPull = false, retryDelay = 1000;
    function schedulePull(delay = 80) {
        pendingPull = true;
        clearTimeout(pullTimer);
        if (!triggerPull || busy || document.hidden) return;
        pullTimer = setTimeout(() => {
            if (!pendingPull || busy || document.hidden) return;
            triggerPull();
            // Gradio may still be applying the previous result and ignore the event.
            if (pendingPull && !busy) schedulePull(1000);
        }, delay);
    }

    window.forgeMobilePull = async (root, outputs) => {
        if (!initialized) {
            initialized = true;
            triggerPull = () => {
                const target = document.querySelector("gradio-app .gradio-container") ||
                    document.querySelector("gradio-app")?.shadowRoot?.querySelector(".gradio-container");
                target?.dispatchEvent(new CustomEvent("gradio", {
                    detail: { id: root, event: "forge_mobile_pull" }
                }));
            };
            const resume = () => { if (!document.hidden) schedulePull(); };
            window.addEventListener("pageshow", resume);
            document.addEventListener("visibilitychange", resume);
            window.addEventListener("online", resume);
        }
        if (busy) { pendingPull = true; return []; }
        pendingPull = false;
        clearTimeout(pullTimer);
        let delay = 80;
        busy = true;
        try {
            const response = await request(prefix + "/state?since=" + revision, { cache: "no-store", signal: AbortSignal.timeout(12000) });
            if (!response.ok) throw new Error("Could not pull workspace");
            retryDelay = 1000;
            if (response.status === 204) {
                if (status?.textContent === "Reconnecting to the PC…") renderJobStatus(jobs);
                return [];
            }
            const state = await response.json();
            if (!jobsConnected) renderJobStatus(state.jobs);
            const previous = savedResults;
            savedResults = state.results;
            if (state.revision === revision) return [];
            revision = state.revision;
            return outputs.map((id) => {
                const props = state.results[id];
                return props && JSON.stringify(props) !== JSON.stringify(previous[id])
                    ? { ...props, __type__: "update" }
                    : { __type__: "update" };
            });
        } catch {
            pendingPull = true;
            delay = retryDelay;
            retryDelay = Math.min(30000, retryDelay * 2);
            showStatus("Reconnecting to the PC…");
            return [];
        } finally {
            busy = false;
            if (pendingPull) schedulePull(delay);
        }
    };
})();
