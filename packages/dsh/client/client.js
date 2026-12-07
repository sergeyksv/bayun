// bayun client for dsh web: a right-sidebar tab showing the bayun UI (served by the
// Host half of this plugin at /bayun) for the current session's workspace, a guide entry
// to open it, and a header button. Plain JS in the dsh client module format, no build.
window.__ModuleLoader__.load({
  id: "@bayun/dsh",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const react = require("react");
    const h = react.createElement;

    const TAB_ID = "@bayun/dsh:panel";
    const TAB_KIND = "bayun";
    const UI = "/bayun";
    const inject = ["slots"];

    const noop = () => {};
    const get = (ctx, name) => {
      try {
        return typeof ctx.get === "function" ? ctx.get(name) : undefined;
      } catch {
        return undefined;
      }
    };

    /** The session's working directory, from the sessions service (list snapshot or row). */
    function sessionCwd(ctx, sessionId) {
      if (!sessionId) return null;
      const pick = (row) => {
        const cwd = row && ((row.header && row.header.cwd) || row.cwd);
        return typeof cwd === "string" && cwd ? cwd : null;
      };
      const sessions = get(ctx, "sessions");
      if (!sessions) return null;
      try {
        const snap = sessions.list && typeof sessions.list.getSnapshot === "function" ? sessions.list.getSnapshot() : null;
        const hit = pick(snap && snap.byId ? snap.byId[sessionId] : null);
        if (hit) return hit;
      } catch {}
      try {
        if (typeof sessions.get === "function") return pick(sessions.get(sessionId));
      } catch {}
      return null;
    }

    function Mark(props) {
      const size = (props && props.size) || 16;
      // A crescent: bayun lulls to sleep.
      return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("path", { d: "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z" }));
    }

    function Panel(props) {
      const cwd = props.cwd;
      const src = cwd ? `${UI}/here?cwd=${encodeURIComponent(cwd)}&embed=1` : `${UI}/?embed=1`;
      return h("iframe", {
        key: src,
        src,
        title: "bayun",
        style: { width: "100%", height: "100%", border: 0, display: "block", background: "transparent" },
      });
    }

    function apply(ctx) {
      console.info("[bayun] client loaded");
      // Tab type: a page opened by kind, with an entry box on the guide page. The service
      // may arrive after this plugin applied, so wait for it in a sub-plugin.
      ctx.inject(["sidebarRightTabs"], (sub) => {
        sub.effect(() => {
          const tabs = sub.sidebarRightTabs;
          try {
            if (typeof tabs.get === "function" && tabs.get(TAB_KIND)) return noop;
          } catch {}
          try {
            return tabs.register({
              id: TAB_ID,
              kind: TAB_KIND,
              title: () => "bayun",
              guide: [{
                id: "@bayun/dsh:guide",
                order: 40,
                title: () => "bayun",
                description: () => "Dreams, lore and recap of this workspace, with links to the source sessions",
                icon: (size) => h(Mark, { size }),
              }],
            });
          } catch (err) {
            console.warn("[bayun] tab type registration failed:", err);
            return noop;
          }
        }, "bayun: tab type");
      });

      ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab", () => ctx.slots.register({
        name: "sidebar.right.pane.tab",
        key: TAB_ID,
        inject: (sessionId) => ({ sessionId }),
      }, (props) => h(Panel, { cwd: sessionCwd(ctx, props && props.sessionId) }))), "bayun: tab body");

      ctx.effect(() => ctx.slots.inject("sidebar.right.pane.tab.title", () => ctx.slots.register({
        name: "sidebar.right.pane.tab.title",
        key: TAB_ID,
      }, () => "bayun")), "bayun: tab title");

      // Header button: opens (or reveals) the bayun tab.
      ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
        name: "conversation.session.header.actions",
        id: "@bayun/dsh:open",
        order: 40,
        inject: (sessionId) => ({ sessionId }),
      }, () => h("button", {
        type: "button",
        title: "bayun: dreams, lore and recap of this workspace",
        "aria-label": "bayun",
        onClick: () => {
          const sb = get(ctx, "sidebarRight");
          try {
            if (sb && typeof sb.openTab === "function") sb.openTab(TAB_KIND);
          } catch (err) {
            console.warn("[bayun] cannot open the tab:", err);
          }
        },
        style: { background: "transparent", border: 0, padding: 4, cursor: "pointer", color: "inherit", display: "inline-flex", opacity: 0.8 },
      }, h(Mark, { size: 16 })))), "bayun: header button");
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
