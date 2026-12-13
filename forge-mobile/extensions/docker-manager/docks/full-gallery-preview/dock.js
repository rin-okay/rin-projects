window.ForgeMobileDockManager.registerDock({
    id: "full-gallery-preview",
    name: "Full Gallery Preview",
    mount(container, ctx) { window.ForgeMobileGallery.mount(container, ctx, true); },
    unmount(container) { container._fmCleanup?.(); },
});
