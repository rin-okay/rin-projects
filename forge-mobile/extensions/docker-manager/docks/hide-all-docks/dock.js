(() => {
    "use strict";

    const DOCK_ID = "hide-all-docks";
    const HIDDEN_CLASS = "fm-fdm-hidden-by-hide-all-dock";

    function mount(container, ctx) {
        const canvas = ctx.shell.parentElement;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "fm-fdm-hide-all-docks-button tool secondary";
        button.textContent = "🙈";
        button.title = "Hide all other docks";
        button.setAttribute("aria-label", "Hide all other docks");
        container.append(button);

        let hidden = false;
        let canvasObserver = null;

        function updateButton() {
            button.dataset.mode = hidden ? "restore" : "hide";
            button.textContent = hidden ? "👁️" : "🙈";
            button.title = hidden ? "Restore all hidden docks" : "Hide all other docks";
            button.setAttribute("aria-label", button.title);
        }

        function hideOtherDock(shell) {
            if (!hidden || !shell || shell === ctx.shell) return;
            if (!shell.classList?.contains("fm-fdm-dock-shell") || shell.parentElement !== canvas) return;
            shell.classList.add(HIDDEN_CLASS);
        }

        function hideAllOthers() {
            hidden = true;
            for (const shell of canvas.children) hideOtherDock(shell);
            updateButton();
            ctx.requestPosition();
        }

        function restoreAll() {
            hidden = false;
            for (const shell of canvas.querySelectorAll(`:scope > .${HIDDEN_CLASS}`)) {
                shell.classList.remove(HIDDEN_CLASS);
            }
            updateButton();
            ctx.requestPosition();
        }

        function observeNewDocks() {
            canvasObserver?.disconnect();
            canvasObserver = new MutationObserver((mutations) => {
                if (!hidden) return;
                for (const mutation of mutations) {
                    for (const node of mutation.addedNodes || []) {
                        if (!(node instanceof Element)) continue;
                        hideOtherDock(node);
                    }
                }
            });
            canvasObserver.observe(canvas, { childList: true });
        }

        button.addEventListener("click", () => {
            if (hidden) restoreAll();
            else hideAllOthers();
        });

        observeNewDocks();
        updateButton();

        container._fdmHideAllDocksCleanup = () => {
            canvasObserver?.disconnect();
            canvasObserver = null;
            restoreAll();
        };
    }

    function unmount(container) {
        container._fdmHideAllDocksCleanup?.();
        delete container._fdmHideAllDocksCleanup;
    }

    window.ForgeMobileDockManager.registerDock({
        id: DOCK_ID,
        name: "Hide / Restore Docks",
        mount,
        unmount,
    });
})();
