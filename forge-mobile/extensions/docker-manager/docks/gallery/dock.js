window.ForgeMobileDockManager.registerDock({
    id: "gallery",
    name: "Gallery Dock",
    mount(container, ctx) { window.ForgeMobileGallery.mount(container, ctx, false); },
    unmount(container) { container._fmCleanup?.(); },
});
