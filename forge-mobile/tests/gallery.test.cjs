const {test} = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const load = file => readFileSync(path.join(__dirname,"..",file),"utf8");

class Element extends EventTarget {
    children = [];
    dataset = {};
    style = {};
    isConnected = true;
    clientWidth = 400;
    clientHeight = 800;
    get firstChild() { return this.children[0]; }
    get lastChild() { return this.children.at(-1); }
    getAttribute(name) { return this[name]; }
    setAttribute(name,value) { this[name] = value; }
    removeAttribute(name) { delete this[name]; }
    append(...nodes) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
    remove() { this.isConnected = false; this.parent.children.splice(this.parent.children.indexOf(this),1); }
    set innerHTML(html) {
        this.parts = {img:new Element(),span:new Element(),button:Array.from({length:4},()=>new Element())};
    }
    querySelector(selector) { return this.parts?.[selector]; }
    querySelectorAll(selector) { return this.parts[selector]; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    setPointerCapture() {}
    toggleAttribute() {}
}

test("preview opens without native preview, preserves buttons, swipes, zooms and closes", () => {
    const body = new Element(), container = new Element(), gallery = new Element();
    let confirmSave, refresh, frame, clicks = 0, saves = 0;
    const items = Array.from({length:8},(_,i) => {
        const item = new Element(), img = new Element();
        item.matches = () => i === 0;
        img.src = "image"+i;
        item.parts = {img};
        item.click = () => clicks++;
        return item;
    });
    gallery.querySelectorAll = selector => selector.endsWith("lg") ? items : [];
    const log = new Element();
    const window = {};
    vm.runInNewContext(load("extensions/docker-manager/javascript/mobile-gallery.js"), {
        window, document:{body,createElement:()=>new Element()},
        setTimeout, clearTimeout,
        MutationObserver:class {
            constructor(fn){this.fn=fn;}
            observe(target){if(target===log) confirmSave=this.fn; else refresh=this.fn;}
            disconnect(){}
        },
        ResizeObserver:class { observe(){} disconnect(){} },
        requestAnimationFrame(fn){ frame=fn; return 1; }, cancelAnimationFrame(){}
    });
    const ctx = {getById:id=>id.startsWith("html_log_") ? log : id.startsWith("save_") ? {matches:()=>true,click:()=>saves++} : gallery,
        currentGenerationTab:()=>"txt2img",onLifecycle(){},setVisible(){},requestPosition(){}};
    window.ForgeMobileGallery.mount(container,ctx,true);
    const [main,strip] = container.firstChild.children;
    const buttons = [...strip.children];
    for(let i=0;i<30;i++) { refresh(); frame(); }
    assert.equal(buttons.length,8);
    buttons.forEach((button,i)=>assert.equal(button,strip.children[i]));
    main.onclick();
    assert.equal(clicks,0);
    const dialog = body.firstChild, image = dialog.parts.img;
    assert.equal(image.src,"image0");
    const touch = (type,id,x,timeStamp=0) => image["on"+type]({
        type,pointerId:id,pointerType:"touch",button:0,clientX:x,clientY:50,timeStamp
    });
    touch("pointerdown",1,200);
    touch("pointerup",1,200,600);
    image.onclick();
    assert.equal(dialog.open,true,"the release after a long press leaves the viewer open");
    touch("pointerdown",1,200);
    touch("pointerup",1,100);
    image.onclick();
    assert.equal(dialog.open,true);
    assert.equal(image.src,"image1");
    assert.equal(clicks,1);
    touch("pointerdown",1,100);
    touch("pointerdown",2,150);
    touch("pointermove",2,200);
    assert.match(image.style.transform,/scale\(2\)/);
    touch("pointerup",2,200);
    touch("pointerup",1,100);
    image.onclick();
    assert.equal(dialog.open,true);
    dialog.parts.button[2].onclick();
    dialog.parts.button[2].onclick();
    assert.equal(saves,1);
    assert.equal(dialog.parts.button[2].dataset.state,"pending");
    log.textContent = "Saved: image.png";
    confirmSave();
    assert.equal(dialog.parts.button[2].textContent,"✓ Saved");
    touch("pointerdown",1,60);
    touch("pointerup",1,60);
    image.onclick();
    refresh(); frame();
    assert.equal(body.children.length,0);
    container._fmCleanup();
    const compact = new Element();
    window.ForgeMobileGallery.mount(compact,ctx,false);
    compact.firstChild.children[2].onclick();
    assert.equal(body.firstChild.parts.img.src,"image2");
    compact._fmCleanup();
    assert.equal(body.children.length,0);
});

test("unchanged job snapshots stay idle, revision changes and resume trigger pulls", async () => {
    const window = new EventTarget(), document = new EventTarget();
    const calls = [], timers = new Map();
    let source, id = 0, server = 0, pending;
    window.forgeMobileRevision = 0;
    window.confirm = () => true;
    window.fetch = async url => {
        calls.push(url);
        return {ok:true,status:url.endsWith("="+server)?204:200,
            json:async()=>({revision:server,jobs:[],results:{4:{value:["new"]}}})};
    };
    document.body = new Element();
    document.createElement = () => new Element();
    const controls = {
        "txt2img_hr-visible-checkbox": {checked:false},
        "txt2img_hr-checkbox": {querySelector:()=>({checked:true})},
        "img2img_hires_fix_enable": {querySelector:()=>({checked:false})}
    };
    document.getElementById = id => controls[id] || null;
    document.querySelector = () => ({dispatchEvent(){ pending = window.forgeMobilePull(0,[4]); }});
    vm.runInNewContext(load("mobile.js"),{window,document,AbortSignal,Event,CustomEvent,
        EventSource:class { constructor(){source=this;} close(){} },
        setTimeout(fn){timers.set(++id,fn);return id;},clearTimeout(n){timers.delete(n);} });
    const args = [true, true];
    window.forgeMobileReadHiresToggle(args,[0,"txt2img_hr-checkbox","txt2img_hr-visible-checkbox"]);
    window.forgeMobileReadHiresToggle(args,[1,"img2img_hires_fix_enable",null]);
    assert.deepEqual(args,[false,false]);
    controls["txt2img_hr-visible-checkbox"].checked = true;
    window.forgeMobileReadHiresToggle(args,[0,"txt2img_hr-checkbox","txt2img_hr-visible-checkbox"]);
    assert.deepEqual(args,[true,false]);
    document.dispatchEvent(new Event("forge-mobile-ready"));
    await window.forgeMobilePull(0,[4]);
    const emit = () => source.onmessage({data:JSON.stringify({jobs:[],revision:server})});
    for(let i=0;i<10;i++) emit();
    assert.equal(timers.size,0);
    assert.equal(calls.length,1);
    server++;
    emit(); emit();
    async function run() {
        assert.equal(timers.size,1);
        const [[k,fn]] = timers; timers.delete(k); fn(); return pending;
    }
    assert.equal((await run())[0].value[0],"new");
    document.hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    assert.equal(timers.size,0);
    document.hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await run();
    assert.equal(calls.at(-1),"/_forge_mobile/state?since=1");
    assert.equal(timers.size,0);
});

test("mobile Hide / Restore touches only docks on its own canvas", () => {
    const makeShell = (classes) => ({classList: Object.assign(new Set(classes), {
        contains(value) { return this.has(value); },
        remove(value) { this.delete(value); }
    })});
    const hidden = "fm-fdm-hidden-by-hide-all-dock";
    const native = makeShell(["fdm-dock-shell", "fdm-hidden-by-hide-all-dock"]);
    const toggle = makeShell(["fm-fdm-dock-shell"]);
    const gallery = makeShell(["fm-fdm-dock-shell"]);
    const canvas = {
        children: [toggle, gallery],
        querySelectorAll: () => canvas.children.filter(shell => shell.classList.has(hidden))
    };
    toggle.parentElement = gallery.parentElement = canvas;
    let click, registration, onMutation;
    const button = {dataset: {}, setAttribute() {}, addEventListener(type, callback) { click = callback; }};
    vm.runInNewContext(load("extensions/docker-manager/docks/hide-all-docks/dock.js"), {
        window: {ForgeMobileDockManager: {registerDock(dock) { registration = dock; }}},
        document: {createElement: () => button},
        Element: Object,
        MutationObserver: class {
            constructor(callback) { onMutation = callback; }
            observe(target) { assert.equal(target, canvas); }
            disconnect() {}
        }
    });
    const container = {append() {}};
    registration.mount(container, {shell: toggle, requestPosition() {}});
    click();
    assert.equal(gallery.classList.has(hidden), true);
    assert.equal(toggle.classList.has(hidden), false);
    const opened = makeShell(["fm-fdm-dock-shell"]);
    opened.parentElement = canvas;
    canvas.children.push(opened);
    onMutation([{addedNodes: [opened]}]);
    assert.equal(opened.classList.has(hidden), true);
    registration.unmount(container);
    assert.equal(gallery.classList.has(hidden), false);
    assert.equal(opened.classList.has(hidden), false);
    assert.deepEqual([...native.classList], ["fdm-dock-shell", "fdm-hidden-by-hide-all-dock"]);
    assert.equal(gallery.classList.has("fdm-dock-shell"), false);
});
