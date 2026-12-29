// Host bridge loader: navigates Magpie's page frame to the Team Pool local service
// (preferring window.magpie.service proxy so magpie web stays on Magpie's origin).
(async () => {
  const DEFAULT_PORT = 3466;
  const words = {
    en: {
      title: "Team Pool",
      connecting: "Connecting to the local Team Pool service…",
      stopped: (port) => `The local Team Pool service is not running (127.0.0.1:${port}).`,
      remote: (port) => `The service listens on 127.0.0.1:${port} on the machine running magpie. Open it via Magpie Web or forward that port.`,
      retry: "Retry",
    },
    zh: {
      title: "团队弹性池",
      connecting: "正在连接本地团队弹性池服务…",
      stopped: (port) => `本地团队弹性池服务未运行（127.0.0.1:${port}）。`,
      remote: (port) => `服务监听在运行 Magpie 的机器本机 127.0.0.1:${port}，请通过 Magpie Web 代理访问或做端口转发。`,
      retry: "重试",
    },
  };

  let port = DEFAULT_PORT;
  let theme = "light";
  let lang = String(navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en";
  let tokens = null;
  let service = "";

  function followLanguage(value) {
    lang = String(value || "").toLowerCase().startsWith("zh") ? "zh" : "en";
    const text = words[lang];
    document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
    document.title = text.title;
    document.getElementById("title").textContent = text.title;
    document.getElementById("said").textContent = text.connecting;
    document.getElementById("retry").textContent = text.retry;
  }

  try {
    const current = await window.magpie?.ready;
    if (current) {
      theme = current.dark ? "dark" : "light";
      if (current.lang) lang = String(current.lang).toLowerCase().startsWith("zh") ? "zh" : "en";
      tokens = current.tokens || null;
    }
  } catch {
    // Bridge unavailable
  }

  try {
    const options = await window.magpie?.options?.get?.();
    const value = Number(options?.port);
    if (Number.isInteger(value) && value > 0 && value < 65536) port = value;
  } catch {
    // Use default port
  }

  try {
    const value = window.magpie?.service;
    if (typeof value === "string" && /^https?:\/\//.test(value)) service = value;
  } catch {
    // Fallback to loopback
  }

  followLanguage(lang);

  const query = new URLSearchParams();
  query.set("theme", theme);
  query.set("lang", lang);
  query.set("_", String(Date.now()));
  if (tokens && typeof tokens === "object") {
    try {
      const slim = {};
      for (const [k, v] of Object.entries(tokens)) {
        const text = String(v ?? "").trim();
        if (text) slim[k] = text;
      }
      if (Object.keys(slim).length) {
        query.set("tokens", btoa(unescape(encodeURIComponent(JSON.stringify(slim)))));
      }
    } catch {
      // Ignore theme token encoding errors
    }
  }

  const retry = document.getElementById("retry");
  retry.hidden = false;
  retry.addEventListener("click", () => location.reload());

  if (service) {
    const sep = service.includes("?") ? "&" : "?";
    location.replace(service + sep + query.toString());
    return;
  }

  const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
  if (!local) {
    document.getElementById("said").textContent = words[lang].remote(port);
    return;
  }

  setTimeout(() => {
    const el = document.getElementById("said");
    if (el) el.textContent = words[lang].stopped(port);
  }, 5000);

  location.replace(`http://127.0.0.1:${port}/?${query.toString()}`);
})();
