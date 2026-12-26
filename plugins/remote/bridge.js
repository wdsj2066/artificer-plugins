import http from "node:http";
import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import {
  randomBytes,
  randomUUID,
  createHash,
  timingSafeEqual,
} from "node:crypto";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
// 配对码有效期与批准后凭据重领窗口：手机在弱网下可能收不到响应或重复轮询，
// 客户端需要拿回同一份凭据而不是被迫重新配对。
const PAIR_CODE_TTL = 300000;
const PAIR_REQUEST_TTL = 300000;
const TOKEN_PICKUP_TTL = 120000;
const fail = (status, message, code, extra = {}) =>
  Object.assign(new Error(message), { status, code }, extra);
const isValidHash = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const gzipAsync = promisify(gzip);
// 大 JSON（消息历史、插件/会话清单）压缩后再过手机网络，流式对话保持原样透传。
const GZIP_MIN_BYTES = 1024;
const acceptsGzip = (req) =>
  /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || ""));
// 仅对显式请求分页的列表在桥接层分页，避免向手机传输完整资源。
export function pageResource(payload, key, params) {
  const data = payload.data ?? payload;
  let items = Array.isArray(data) ? data : data[key];
  if (!Array.isArray(items)) return payload;
  if (key === "sessions") {
    const workspace = params.get("remoteWorkspace"), search = params.get("remoteSearch")?.toLowerCase();
    items = items.filter(item => (!workspace || item.workspaceId === workspace) && (!search || (item.title || "").toLowerCase().includes(search)));
  }
  const limit = Math.max(1, Math.min(100, Number(params.get("remoteLimit")) || 30));
  const offset = Math.max(0, Number(params.get("remoteOffset")) || 0);
  const result = { ...(Array.isArray(data) ? {} : data), [key]: items.slice(offset, offset + limit), total: items.length, hasMore: offset + limit < items.length };
  return payload.data ? { ...payload, data: result } : result;
}
// 手机端历史消息默认不传工具结果与思考正文，展开“已工作”时再按 messageId 取回。
export function stripMessageDetails(payload) {
  const stripMessage = (message) => {
    const metadata = message?.metadata;
    if (!metadata || typeof metadata !== "object") return message;
    if (!("tool_result" in metadata) && !("reasoning_content" in metadata))
      return message;
    const next = { ...metadata };
    if ("tool_result" in metadata) {
      delete next.tool_result;
      next.tool_result_remote = true;
    }
    if ("reasoning_content" in metadata) {
      delete next.reasoning_content;
      next.reasoning_remote = true;
    }
    return { ...message, metadata: next };
  };
  if (Array.isArray(payload?.data?.messages))
    return {
      ...payload,
      data: {
        ...payload.data,
        messages: payload.data.messages.map(stripMessage),
      },
    };
  if (Array.isArray(payload?.messages))
    return { ...payload, messages: payload.messages.map(stripMessage) };
  return payload;
}
export function allowedPath(method, path) {
  // 仅代理已审阅业务路由，管理 Remote 的路由不对手机开放。
  if (!["GET", "POST", "PUT", "DELETE"].includes(method)) return false;
  if (method === "GET" && path.split("?")[0] === "/api/plugins") return true;
  const pluginPath = path.split("?")[0];
  if (
    method === "GET" &&
    ["/api/plugins/platform", "/api/plugins/install/history"].includes(
      pluginPath,
    )
  )
    return true;
  if (
    method === "POST" &&
    ["/api/plugins/install/start", "/api/plugins/install/cancel"].includes(
      pluginPath,
    )
  )
    return true;
  if (
    method === "POST" &&
    /^\/api\/plugins\/(?!remote\/)[a-zA-Z0-9_-]+\/toggle$/.test(pluginPath)
  )
    return true;
  if (
    method === "POST" &&
    /^\/api\/plugins\/(?!remote\/)[a-zA-Z0-9_-]+\/build$/.test(pluginPath)
  )
    return true;
  if (
    method === "GET" &&
    /^\/api\/plugins\/[a-zA-Z0-9_-]+\/icon$/.test(pluginPath)
  )
    return true;
  if (
    method === "GET" &&
    (/^\/plugins-dist\/[a-zA-Z0-9_./-]+$/.test(pluginPath) ||
      /^\/api\/plugin-assets\/[a-zA-Z0-9_./-]+$/.test(pluginPath) ||
      /^\/api\/plugin-runtime\/[a-zA-Z0-9_./-]+$/.test(pluginPath)) &&
    !pluginPath.includes("..")
  )
    return true;
  if (
    method === "DELETE" &&
    /^\/api\/plugins\/(?!remote$)[a-zA-Z0-9_-]+$/.test(pluginPath)
  )
    return true;
  if (
    method === "GET" &&
    /^\/api\/sessions\/[a-zA-Z0-9_-]+\/message-details$/.test(
      path.split("?")[0],
    )
  ) {
    if (!path.includes("?")) return false;
    const params = new URLSearchParams(path.slice(path.indexOf("?") + 1));
    const roundId = params.get("roundId") || "";
    const ids = (params.get("messageIds") || "").split(",").filter(Boolean);
    return (
      /^[a-zA-Z0-9_-]+$/.test(roundId) &&
      ids.length > 0 &&
      ids.length <= 50 &&
      ids.every((id) => /^[a-zA-Z0-9_-]+$/.test(id)) &&
      [...params.keys()].every((key) =>
        ["roundId", "messageIds"].includes(key),
      )
    );
  }
  if (
    ["GET", "PUT"].includes(method) &&
    /^\/api\/plugins\/(?!remote\/)[a-zA-Z0-9_-]+\/settings$/.test(path)
  )
    return true;
  if (
    !/^\/api\/(workspaces|sessions|agents|models|chat|config|skills|tools|commands|memories)(\/|\?|$)/.test(
      path,
    ) &&
    !(method === "GET" && path.startsWith("/api/system/browse"))
  )
    return false;
  if (/\/config\/(raw|token)(\/|\?|$)/.test(path)) return false;
  // 编码斜杠在 filePath 查询值中是正常文件路径，不能按路由逃逸误拦截。
  // 仍由宿主的会话资源接口校验文件归属；插件不直接读取任意电脑文件。
  const queryAt = path.indexOf("?");
  const pathname = queryAt < 0 ? path : path.slice(0, queryAt);
  if (
    method === "GET" &&
    /^\/api\/sessions\/[a-zA-Z0-9_-]+\/artifacts\/(raw|download|content|handlers)$/.test(
      pathname,
    ) &&
    queryAt >= 0
  ) {
    const params = new URLSearchParams(path.slice(queryAt + 1));
    const filePath = params.get("filePath");
    return (
      !!filePath &&
      params.getAll("filePath").length === 1 &&
      [...params.keys()].every((key) => key === "filePath") &&
      !/[\x00-\x1f]/.test(filePath) &&
      !filePath.replace(/\\/g, "/").split("/").includes("..") &&
      !/%2e|%2f|%5c/i.test(filePath)
    );
  }
  if (method === "GET" && pathname === "/api/system/browse") {
    if (queryAt < 0) return true;
    const params = new URLSearchParams(path.slice(queryAt + 1));
    const dirPath = params.get("path") || "";
    return (
      [...params.keys()].every((key) => key === "path") &&
      !/[\x00-\x1f]/.test(dirPath) &&
      !dirPath.replace(/\\/g, "/").split("/").includes("..")
    );
  }
  return !path.includes("..") && !/%2e|%2f|%5c/i.test(path);
}
export function createBridge({
  store,
  settings = () => ({}),
  fetchImpl = fetch,
  now = Date.now,
  uploadRoot,
  lookupUpstream,
  ensureUpstream,
  bootstrapToken = "",
}) {
  let hostId = store.get("hostId");
  if (!hostId) {
    hostId = randomUUID();
    store.set("hostId", hostId);
  }
  const devices = () => store.get("devices") || [];
  const pending = new Map();
  const attempts = new Map();
  const active = new Map();
  let pairing = null;
  // 上游地址解析优先级：手动填写 > 自动探测 > 内置默认值。
  // 自动探测由 server.js 通过管理请求的 Host 头提供，避免用户手写端口。
  function resolveUpstream() {
    const cfg = settings();
    const manual = String(cfg.upstream || "").trim();
    if (manual) return { origin: manual, source: "manual" };
    const detected = lookupUpstream?.();
    if (detected) return { origin: detected, source: "auto" };
    return { origin: "http://127.0.0.1:8080", source: "default" };
  }
  const json = async (res, status, data) => {
    const body = Buffer.from(JSON.stringify(data));
    const headers = {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      Vary: "Accept-Encoding",
    };
    if (res.req && body.length >= GZIP_MIN_BYTES && acceptsGzip(res.req)) {
      try {
        const compressed = await gzipAsync(body);
        res.writeHead(status, {
          ...headers,
          "Content-Encoding": "gzip",
          "Content-Length": compressed.length,
        });
        res.end(compressed);
        return;
      } catch {}
    }
    res.writeHead(status, { ...headers, "Content-Length": body.length });
    res.end(body);
  };
  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 10 * 1024 * 1024) throw fail(413, "请求过大");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  function authenticate(req) {
    const token = req.headers.authorization?.replace(/^Bearer /, "") || "";
    if (!token) throw fail(401, "设备未配对或已被撤销", "E_PAIR_REQUIRED");
    const digest = hash(token);
    // 摘要格式异常（存储损坏或旧数据）按无效设备处理，不能让它抛异常
    // 冒泡成 502，把真实原因掩盖成"电脑端请求失败"。
    const device = devices().find(
      (d) =>
        isValidHash(d?.tokenHash) &&
        timingSafeEqual(Buffer.from(d.tokenHash, "hex"), Buffer.from(digest, "hex")),
    );
    if (!device) throw fail(401, "设备未配对或已被撤销", "E_PAIR_REQUIRED");
    if (req.headers["x-artificer-host"] !== hostId)
      throw fail(409, "电脑身份不匹配，请在手机端重新配对", "E_HOST_MISMATCH");
    return device;
  }
  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (
      origin &&
      ![
        "https://localhost",
        "http://localhost",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
      ].includes(origin)
    )
      return json(res, 403, { error: "不支持的来源" });
    if (origin) res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-Artificer-Host, ngrok-skip-browser-warning",
    );
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, DELETE, OPTIONS",
    );
    res.setHeader(
      "Access-Control-Expose-Headers",
      "Content-Disposition, Content-Type",
    );
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Max-Age", "600");
      res.writeHead(204);
      return res.end();
    }
    const path = req.url;
    try {
      if (req.method === "GET" && path === "/remote/info")
        return json(res, 200, {
          hostId,
          name: "Artificer",
          protocol: 1,
          capabilities: ["pairing", "api-bridge", "detached-stream"],
        });
      if (req.method === "POST" && path === "/remote/pair") {
        for (const [id, item] of pending)
          if (
            (item.state === "pending" ? item.expiresAt : item.tokenExpiresAt) <
            now()
          )
            pending.delete(id);
        for (const [ip, item] of attempts)
          if (item.until < now()) attempts.delete(ip);
        // 经由本机隧道（ngrok 等）转发时套接字来源恒为回环地址，
        // 需按转发头区分设备，否则所有手机共用一份限流额度。
        const socketIp = req.socket.remoteAddress || "";
        const forwarded = req.headers["x-forwarded-for"];
        const loopback = /^(::1|::ffff:127\.0\.0\.1|127\.0\.0\.1)$/.test(socketIp);
        const ip =
          loopback && forwarded
            ? String(forwarded).split(",")[0].trim() || socketIp
            : socketIp;
        const a = attempts.get(ip) || { count: 0, until: now() + 60000 };
        if (a.until < now()) {
          a.count = 0;
          a.until = now() + 60000;
        }
        attempts.set(ip, a);
        if (++a.count > 8) {
          const retryAfter = Math.max(1, Math.ceil((a.until - now()) / 1000));
          throw fail(429, `尝试过多，请 ${retryAfter} 秒后重试`, "E_RATE_LIMITED", {
            retryAfter,
          });
        }
        const input = JSON.parse((await body(req)).toString());
        if (
          !pairing ||
          pairing.expiresAt < now() ||
          input.code !== pairing.code
        )
          throw fail(
            403,
            "配对码无效或已过期，请在电脑端重新生成",
            "E_PAIR_CODE_INVALID",
          );
        // 同一配对码重复提交视为同一次请求（手机超时重发或双击），
        // 返回同一 requestId，而不是让手机撞上"配对码已过期"。
        if (pairing.requestId) {
          const existing = pending.get(pairing.requestId);
          if (
            existing &&
            existing.state === "pending" &&
            existing.expiresAt > now()
          ) {
            a.count = 0;
            return json(res, 202, {
              requestId: existing.id,
              state: existing.state,
            });
          }
        }
        if (pending.size >= 32)
          throw fail(429, "待处理请求过多", "E_RATE_LIMITED", {
            retryAfter: 30,
          });
        const id = secret();
        pending.set(id, {
          id,
          name: String(input.name || "Android 手机").slice(0, 80),
          expiresAt: now() + PAIR_REQUEST_TTL,
          state: "pending",
        });
        pairing.requestId = id;
        // 正常提交成功后清零该来源计数，避免用户重连被自己的成功尝试限流。
        a.count = 0;
        return json(res, 202, { requestId: id });
      }
      if (req.method === "GET" && path?.startsWith("/remote/pair/")) {
        const id = path.slice("/remote/pair/".length);
        const item = pending.get(id);
        const alive =
          item &&
          (item.state === "pending"
            ? item.expiresAt > now()
            : item.tokenExpiresAt > now());
        if (!alive) {
          if (item) pending.delete(id);
          throw fail(
            404,
            "配对请求已过期，请在电脑端重新生成配对码",
            "E_PAIR_REQUEST_GONE",
          );
        }
        if (item.state === "rejected") {
          pending.delete(id);
          return json(res, 200, {
            state: "rejected",
            code: "E_PAIR_REJECTED",
            error: "电脑拒绝了配对",
          });
        }
        if (item.state === "approved") {
          // 保留到重领窗口结束：手机可能没收到这次响应，重复轮询必须拿到同一凭据。
          return json(res, 200, {
            state: item.state,
            token: item.token,
            hostId,
            expiresIn: Math.max(
              0,
              Math.ceil((item.tokenExpiresAt - now()) / 1000),
            ),
          });
        }
        return json(res, 200, { state: item.state });
      }
      if (req.method === "POST" && path === "/remote/local-bootstrap") {
        // 仅内置本地环境使用：手机端从原生私有存储取一次性令牌换设备凭据。
        if (!bootstrapToken)
          throw fail(404, "未启用本机运行引导", "E_NOT_FOUND");
        const input = JSON.parse((await body(req)).toString());
        const provided = Buffer.from(String(input.token || ""));
        const expected = Buffer.from(bootstrapToken);
        if (
          provided.length !== expected.length ||
          !timingSafeEqual(provided, expected)
        )
          throw fail(403, "本机运行引导令牌无效", "E_BOOTSTRAP_INVALID");
        const token = secret();
        const device = {
          id: randomUUID(),
          name: String(input.name || "本地环境").slice(0, 80),
          tokenHash: hash(token),
          createdAt: now(),
        };
        const all = devices();
        all.push(device);
        store.set("devices", all);
        return json(res, 200, {
          hostId,
          token,
          deviceId: device.id,
          name: device.name,
        });
      }
      const device = authenticate(req);
      if (active.size >= 64) throw fail(429, "连接过多，请稍后重试");
      if (req.method === "POST" && path === "/remote/upload") {
        if (!uploadRoot) throw fail(503, "文件接收未配置");
        const input = JSON.parse((await body(req)).toString());
        if (
          typeof input.content !== "string" ||
          !/^[A-Za-z0-9+/]*={0,2}$/.test(input.content)
        )
          throw fail(400, "文件编码无效");
        const bytes = Buffer.from(input.content, "base64");
        if (!bytes.length || bytes.length > 5 * 1024 * 1024)
          throw fail(413, "单个文件需在 1B–5MB 之间");
        const name = basename(String(input.name || "attachment"))
          .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
          .slice(0, 120);
        const dir = join(uploadRoot, device.id);
        await mkdir(dir, { recursive: true });
        const filePath = join(dir, `${randomUUID()}-${name}`);
        await writeFile(filePath, bytes, { flag: "wx" });
        return json(res, 201, {
          success: true,
          data: {
            name,
            path: filePath,
            size: bytes.length,
            mimeType: String(
              input.mimeType || "application/octet-stream",
            ).slice(0, 128),
          },
        });
      }
      if (!allowedPath(req.method, path)) throw fail(404, "接口未开放");
      const cfg = settings();
      // 宿主可能先加载插件、后监听 API 端口，启动期探测会落空；
      // 手机请求到来时若仍无上游，补一次探测，避免必须打开配置界面。
      if (!String(cfg.upstream || "").trim() && !lookupUpstream?.() && ensureUpstream)
        await ensureUpstream();
      const upstreamTarget = resolveUpstream();
      const target = new URL(upstreamTarget.origin);
      if (
        !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) ||
        target.protocol !== "http:"
      )
        throw fail(500, "上游必须是本机 HTTP API");
      const payload = ["POST", "PUT"].includes(req.method)
        ? await body(req)
        : undefined;
      const headers = { "Content-Type": "application/json" };
      if (cfg.gatewayToken)
        headers.Authorization = `Bearer ${cfg.gatewayToken}`;
      const controller = new AbortController();
      const entry = { deviceId: device.id, controller, res, streaming: false };
      const key = randomUUID();
      active.set(key, entry);
      let clientClosed = false;
      res.on("close", () => {
        clientClosed = true;
        if (!entry.streaming) controller.abort();
      });
      try {
        entry.streaming = path.split("?")[0] === "/api/chat/stream";
        const upstreamUrl = new URL(path, target.origin);
        const pageKey = req.method === "GET" && upstreamUrl.searchParams.has("remoteLimit")
          ? ({ "/api/workspaces": "workspaces", "/api/config/tools": "tools", "/api/config/model-providers": "modelProviders", "/api/agents": "agents", "/api/plugins": "plugins", "/api/sessions": "sessions" })[upstreamUrl.pathname] : null;
        const pageParams = new URLSearchParams(upstreamUrl.searchParams);
        const lightMessages =
          req.method === "GET" &&
          upstreamUrl.pathname.endsWith("/messages") &&
          upstreamUrl.searchParams.has("remoteLight");
        for (const key of ["remoteLimit", "remoteOffset", "remoteWorkspace", "remoteSearch", "remoteLight"]) upstreamUrl.searchParams.delete(key);
        const detailMatch =
          req.method === "GET" &&
          /^\/api\/sessions\/([a-zA-Z0-9_-]+)\/message-details$/.test(
            upstreamUrl.pathname,
          );
        if (detailMatch) {
          const roundId = upstreamUrl.searchParams.get("roundId");
          const ids = new Set(
            String(upstreamUrl.searchParams.get("messageIds") || "")
              .split(",")
              .filter(Boolean)
              .slice(0, 50),
          );
          const detailUrl = new URL(
            `/api/sessions/${detailMatch[1]}/messages`,
            target.origin,
          );
          detailUrl.searchParams.set("roundId", roundId);
          const detailRes = await fetchImpl(detailUrl, {
            method: "GET",
            headers,
            signal: controller.signal,
            redirect: "error",
          });
          if (!detailRes.ok)
            throw fail(detailRes.status, "消息详情读取失败", "E_UPSTREAM");
          const detailPayload = await detailRes.json();
          const messages = (detailPayload?.data?.messages || [])
            .filter((message) => ids.has(message.id))
            .map((message) => ({
              id: message.id,
              metadata: message.metadata || {},
            }));
          await json(res, 200, { success: true, data: { messages } });
          return;
        }
        const upstream = await fetchImpl(upstreamUrl, {
          method: req.method,
          headers,
          body: payload,
          signal: controller.signal,
          redirect: "error",
        });
        if (pageKey && upstream.ok) {
          const payload = await upstream.json();
          await json(
            res,
            upstream.status,
            pageResource(payload, pageKey, pageParams),
          );
          return;
        }
        if (lightMessages && upstream.ok) {
          const payload = await upstream.json();
          await json(res, upstream.status, stripMessageDetails(payload));
          return;
        }
        const contentType =
          upstream.headers.get("content-type") || "application/json";
        const compressJson =
          req.method === "GET" &&
          !entry.streaming &&
          contentType.includes("application/json") &&
          acceptsGzip(req);
        const responseHeaders = {
          "Content-Type": contentType,
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
          "X-Content-Type-Options": "nosniff",
          ...(compressJson ? { Vary: "Accept-Encoding" } : {}),
          ...(upstream.headers.get("content-disposition")
            ? {
                "Content-Disposition": upstream.headers.get(
                  "content-disposition",
                ),
              }
            : {}),
        };
        if (compressJson) {
          // 仅聚合普通 JSON 响应；对话流和文件下载继续逐块透传，避免延迟首包。
          const chunks = [];
          let rawLength = 0;
          for await (const chunk of upstream.body || []) {
            if (clientClosed) break;
            rawLength += chunk.length;
            chunks.push(chunk);
          }
          if (clientClosed || res.destroyed) return;
          const raw = Buffer.concat(chunks, rawLength);
          if (raw.length >= GZIP_MIN_BYTES) {
            const compressed = await gzipAsync(raw);
            res.writeHead(upstream.status, {
              ...responseHeaders,
              "Content-Encoding": "gzip",
              "Content-Length": compressed.length,
            });
            res.end(compressed);
            return;
          }
          res.writeHead(upstream.status, {
            ...responseHeaders,
            "Content-Length": raw.length,
          });
          res.end(raw);
          return;
        }
        res.writeHead(upstream.status, responseHeaders);
        // 手机断线后继续消费电脑流，保持本地订阅；上游终态或插件停用后释放。
        if (upstream.body)
          for await (const chunk of upstream.body) {
            if (!clientClosed && !res.destroyed) res.write(chunk);
          }
        if (!clientClosed) res.end();
      } finally {
        active.delete(key);
      }
    } catch (error) {
      if (!res.headersSent && !res.destroyed) {
        // 客户端需要区分"凭据失效要重新配对""电脑身份变了""限流等一会"
        // 和"上游不可用"，因此错误必须带稳定错误码，而不是只有一句中文。
        const payload = {
          success: false,
          code: error.code || "E_UPSTREAM",
          error: error.status
            ? error.message
            : "电脑端请求失败，请检查插件设置与本机 API 状态",
        };
        if (error.retryAfter) {
          payload.retryAfter = error.retryAfter;
          res.setHeader("Retry-After", String(error.retryAfter));
        }
        json(res, error.status || 502, payload);
      } else res.end();
    }
  });
  return {
    server,
    status: () => ({
      hostId,
      address: server.address(),
      upstream: resolveUpstream(),
      pairing: pairing && pairing.expiresAt > now() ? pairing : null,
      pending: [...pending.values()]
        .filter((x) => x.expiresAt > now() && x.state === "pending")
        .map(({ id, name }) => ({ id, name })),
      devices: devices().map(({ tokenHash, ...d }) => d),
      activeRequests: active.size,
    }),
    createPairing() {
      pairing = {
        code: randomBytes(4).toString("hex").toUpperCase(),
        expiresAt: now() + PAIR_CODE_TTL,
        requestId: null,
      };
      return { code: pairing.code, expiresAt: pairing.expiresAt };
    },
    approve(id, allow) {
      const item = pending.get(id);
      if (!item || item.state !== "pending" || item.expiresAt < now())
        throw fail(404, "配对请求无效", "E_PAIR_REQUEST_GONE");
      item.state = allow ? "approved" : "rejected";
      item.tokenExpiresAt = now() + TOKEN_PICKUP_TTL;
      if (allow) {
        item.token = secret();
        const all = devices();
        all.push({
          id: randomUUID(),
          name: item.name,
          tokenHash: hash(item.token),
          createdAt: now(),
        });
        store.set("devices", all);
      }
      // 配对码只绑定这一次请求：批准或拒绝后立即失效，避免同码重复配对。
      if (pairing?.requestId === id) pairing = null;
    },
    revoke(id) {
      store.set(
        "devices",
        devices().filter((d) => d.id !== id),
      );
      for (const x of active.values())
        if (x.deviceId === id) {
          x.res.destroy();
          x.controller.abort();
        }
    },
    async close() {
      for (const x of active.values()) {
        x.controller.abort();
        x.res.destroy();
      }
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      pending.clear();
      attempts.clear();
    },
  };
}
