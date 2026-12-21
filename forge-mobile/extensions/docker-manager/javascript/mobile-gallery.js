(() => {
    "use strict";
    // One modal for both gallery docks. Opening never dispatches a native click.
    let viewer;
    function open(owner, entries, index, save) {
        viewer?.close();
        const dialog = document.createElement("dialog");
        dialog.id = "fm-image-viewer";
        dialog.setAttribute("aria-label", "Gallery preview");
        dialog.innerHTML = `<img draggable="false" alt="Gallery preview">
          <div><button type="button" aria-label="Previous image">‹</button>
          <span aria-live="polite"></span><button type="button" aria-label="Next image">›</button>
          <button type="button" class="fm-viewer-save" aria-live="polite">Save</button><button type="button" aria-label="Close preview">×</button></div>`;
        const image = dialog.querySelector("img");
        const [prev, next, favorite, exit] = dialog.querySelectorAll("button");
        const count = dialog.querySelector("span");
        let scale = 1, x = 0, y = 0, gesture, multi = false, dragged = false;
        const points = new Map();
        function paint() {
            const clamp = (v, size) => Math.max(-size, Math.min(size, v));
            x = clamp(x, (scale - 1) * dialog.clientWidth / 2);
            y = clamp(y, (scale - 1) * dialog.clientHeight / 2);
            image.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
        }
        function show(i, select = false) {
            index = (i + entries.length) % entries.length;
            const entry = entries[index];
            if (image.getAttribute("src") !== entry.src) {
                clearSave();
                image.src = entry.src;
                scale = 1;
                x = y = 0;
                paint();
            }
            count.textContent = (index + 1) + " / " + entries.length;
            prev.disabled = next.disabled = entries.length < 2;
            if (select) entry.select();
        }
        let saveTimer, observer;
        function clearSave() {
            clearTimeout(saveTimer);
            observer?.disconnect();
            observer = null;
            favorite.textContent = "Save";
            favorite.disabled = false;
            delete favorite.dataset.state;
        }
        function close() {
            if (viewer?.owner !== owner || !dialog.isConnected) return;
            clearSave();
            viewer = null;
            dialog.close();
            dialog.remove();
        }
        viewer = {owner, close, update(list, selected, selectionChanged) {
            if (!list.length) return;
            const same = list.length === entries.length && list.every((e,i) => e.src === entries[i].src);
            entries = list;
            if (!same || selectionChanged) show(selected);
        }};
        const step = delta => show(index + delta, true);
        prev.onclick = () => step(-1);
        next.onclick = () => step(1);
        favorite.onclick = () => {
            if (favorite.disabled) return;
            clearSave();
            const {button, log} = save();
            function feedback(state, label) {
                clearSave();
                favorite.dataset.state = state;
                favorite.textContent = label;
                saveTimer = setTimeout(clearSave, 1000);
            }
            if (!button || button.disabled) return feedback("error", "Unavailable");
            favorite.disabled = true;
            favorite.dataset.state = "pending";
            favorite.textContent = "Saving…";
            if (log) {
                observer = new MutationObserver(() => {
                    if (/\bSaved\s*:/i.test(log.textContent)) feedback("saved", "✓ Saved");
                });
                observer.observe(log, {childList:true, subtree:true, characterData:true});
            }
            saveTimer = setTimeout(() => feedback("unknown", "Unverified"), 8000);
            button.click();
        };
        exit.onclick = close;
        dialog.oncancel = event => { event.preventDefault(); close(); };
        dialog.onkeydown = event => {
            event.stopPropagation();
            if (event.key === "ArrowLeft") step(-1);
            if (event.key === "ArrowRight") step(1);
        };
        function measure() {
            const [a,b=a] = points.values();
            return {cx:(a.clientX+b.clientX)/2, cy:(a.clientY+b.clientY)/2,
                distance:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY) || 1, x,y,scale};
        }
        let pressStarted = 0;
        let held = false;
        image.oncontextmenu = () => { held = true; };
        image.onpointerdown = e => {
            if (e.button !== 0) return;
            if (!points.size) {
                multi = false;
                dragged = false;
                held = false;
                pressStarted = e.timeStamp;
            }
            points.set(e.pointerId,e);
            // Touch pointers already have implicit capture. Leave the native
            // image callout free to handle a stationary press.
            if (e.pointerType === "mouse") image.setPointerCapture(e.pointerId);
            if (points.size > 1) multi = true;
            gesture = measure();
        };
        image.onpointermove = e => {
            if (!points.has(e.pointerId)) return;
            points.set(e.pointerId,e);
            const now = measure();
            const dx = now.cx-gesture.cx, dy = now.cy-gesture.cy;
            if (Math.hypot(dx,dy) > 9) dragged = true;
            if (points.size > 1) scale = Math.min(6, Math.max(1, gesture.scale*now.distance/gesture.distance));
            if (scale > 1 || multi) {
                const ratio = scale / gesture.scale;
                x = gesture.x + dx + (gesture.cx-dialog.clientWidth/2-gesture.x)*(1-ratio);
                y = gesture.y + dy + (gesture.cy-dialog.clientHeight/2-gesture.y)*(1-ratio);
                paint();
            }
        };
        image.onpointerup = image.onpointercancel = image.onlostpointercapture = e => {
            if (!points.delete(e.pointerId)) return;
            if (e.type !== "pointerup") dragged = true;
            if (points.size) { gesture = measure(); return; }
            if (e.pointerType === "touch" && e.timeStamp - pressStarted >= 450) held = true;
            const dx = e.clientX-gesture.cx, dy = e.clientY-gesture.cy;
            if (Math.hypot(dx,dy)>9) dragged = true;
            if (!multi && scale === 1 && e.type === "pointerup" && Math.abs(dx)>40 && Math.abs(dx)>Math.abs(dy))
                step(dx<0 ? 1 : -1);
        };
        image.onclick = () => { if (!multi && !dragged && !held) close(); };
        document.body.append(dialog);
        dialog.showModal();
        show(index);
    }

    function source(img) {
        if (!img) return "";
        return [img.dataset.src, img.dataset.original, img.dataset.lazySrc, img.getAttribute("src"), img.currentSrc]
            .find(s => s && !/^(about:blank|data:image\/svg\+xml)/i.test(s)) || "";
    }

    function mount(container, ctx, full) {
        const prefix = full ? "fm-fdm-full-gallery-preview" : "fm-fdm-gallery";
        const root = full ? document.createElement("div") : container;
        function make(tag, suffix, title) {
            const el = document.createElement(tag);
            el.className = prefix + "-" + suffix;
            if (tag === "button") el.type = "button";
            if (title) { el.title = title; el.setAttribute("aria-label", title); }
            return el;
        }
        const empty = make("div","empty");
        empty.textContent = "No images";
        const strip = make("div","strip");
        let preview, gallery, frame, lastMode, selected = 0, entries = [], lastRepair;
        const save = () => {
            const node = ctx.getById("save_"+lastMode);
            return {button: node?.matches("button") ? node : node?.querySelector("button"),
                log: ctx.getById("html_log_"+lastMode)};
        };
        if (full) {
            root.className = prefix + "-root";
            const main = make("button","main","Open current gallery image");
            preview = make("img","image");
            preview.alt = "Current gallery image";
            main.append(preview, empty);
            main.onclick = () => { if (entries.length) open(container,entries,selected,save); };
            const grab = make("button","grab","Refresh gallery preview");
            grab.textContent = "↻";
            grab.onclick = () => { lastRepair = null; refresh(); entries[selected]?.select(); };
            root.append(main,strip,grab);
            container.append(root);
        } else root.append(strip,empty);
        function schedule() {
            if (!frame) frame = requestAnimationFrame(() => { frame = 0; refresh(); });
        }
        const observer = new MutationObserver(schedule);
        const size = new ResizeObserver(() => ctx.requestPosition());
        size.observe(root);
        function find(mode) {
            if (!["txt2img","img2img"].includes(mode)) return null;
            const el = ctx.getById(mode+"_gallery");
            return el?.querySelector(".gradio-gallery") || el;
        }
        function refresh() {
            const mode = ctx.currentGenerationTab();
            const current = find(mode);
            if (current !== gallery || mode !== lastMode) {
                observer.disconnect();
                gallery?.removeEventListener("load",schedule,true);
                if (mode !== lastMode && viewer?.owner === container) viewer.close();
                lastMode = mode;
                gallery = current;
                lastRepair = null;
                ctx.setVisible(Boolean(gallery));
                if (gallery) {
                    gallery.addEventListener("load",schedule,true);
                    observer.observe(gallery,{childList:true,subtree:true,attributes:true,
                        attributeFilter:["src","srcset","class","aria-selected","data-selected","data-src","data-original","data-lazy-src"]});
                }
            }
            const grid = [...(gallery?.querySelectorAll(".thumbnail-item.thumbnail-lg") || [])];
            const small = [...(gallery?.querySelectorAll(".thumbnail-item.thumbnail-small") || [])];
            const items = grid.length ? grid : small;
            const active = node => node.matches(".selected,[aria-selected=true],[data-selected=true]");
            let index = small.findIndex(active);
            if (index < 0) index = items.findIndex(active);
            const nativeSrc = source(gallery?.querySelector("button > button > img"));
            entries = items.map((node,i) => ({
                src:source(node.querySelector("img")) || source(small[i]?.querySelector("img")),
                i, select() { if (node.isConnected) node.click(); }
            })).filter(entry => entry.src);
            const previous = selected;
            selected = entries.findIndex(e => e.i === index);
            if (selected < 0) selected = Math.max(0,entries.findIndex(e => e.src === nativeSrc));
            empty.hidden = !!entries.length;
            if (preview) {
                const src = entries[selected]?.src;
                if (!src) preview.removeAttribute("src");
                else if (preview.getAttribute("src") !== src) preview.src = src;
            }
            // Preserve the actual touch targets across native gallery rerenders.
            entries.forEach((entry,i) => {
                let button = strip.children[i];
                if (!button) {
                    button = make("button","thumb",(full ? "Select" : "Open")+" gallery image "+(i+1));
                    const img = make("img","thumb-image");
                    img.alt = "Gallery image "+(i+1);
                    img.decoding = "async";
                    button.append(img);
                    button.onclick = () => {
                        if (!entries[i]) return;
                        if (!full) open(container,entries,i,save);
                        entries[i].select();
                    };
                    strip.append(button);
                }
                if (button.firstChild.getAttribute("src") !== entry.src) button.firstChild.src = entry.src;
                const flag = String(i === selected);
                if (button.dataset.selected !== flag) button.dataset.selected = flag;
            });
            while (strip.children.length > entries.length) strip.lastChild.remove();
            if (viewer?.owner === container) viewer.update(entries,selected,index >= 0 && selected !== previous);
            if (full && entries.length && index < 0 && !nativeSrc && lastRepair !== entries[selected].src) {
                lastRepair = entries[selected].src;
                entries[selected].select();
            }
        }
        ctx.onLifecycle(() => {
            const mode = ctx.currentGenerationTab();
            if (mode !== lastMode || find(mode) !== gallery) schedule();
        });
        container._fmCleanup = () => {
            observer.disconnect();
            size.disconnect();
            gallery?.removeEventListener("load",schedule,true);
            cancelAnimationFrame(frame);
            if (viewer?.owner === container) viewer.close();
            delete container._fmCleanup;
        };
        refresh();
    }
    window.ForgeMobileGallery = {mount};
})();
