import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { dashboardErrorMessage } from "../features/dashboard/useDashboard";
import type { PtracePayload } from "../features/dashboard/types";
import { canSyncIncrementally } from "../features/dashboard/useDashboard";
import { loadPtracePayload, loadPtraceWorkitem, parsePtraceWorkitem, parsePtraceWorkitemDetail, loadPtraceWorkitemComments, loadPtraceWorkitemActivities, loadPtraceWorkitemRelations } from "./ptraceApi";

const { callToolMock, closeMock, connectMock, hasSessionMock } = vi.hoisted(() => {
  const callToolMock = vi.fn();
  const closeMock = vi.fn(async () => undefined);
  return {
    callToolMock,
    closeMock,
    connectMock: vi.fn(async () => ({ client: { callTool: callToolMock, close: closeMock } })),
    hasSessionMock: vi.fn(async () => true),
  };
});

vi.mock("./client", () => ({ connectPtraceMcp: connectMock }));
vi.mock("./oauthProvider", () => ({
  hasStoredPtraceSession: hasSessionMock,
  clearStoredPtraceSession: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  callToolMock.mockReset();
  hasSessionMock.mockResolvedValue(true);
});

describe("ptrace desktop integration guardrails", () => {
  it("preserves complete detail source fields while keeping list parsing compact", () => {
    const raw = { id: "1", productId: "201", subject: "完整详情", productName: "项目", parentId: "10", cycleBusinessSeconds: 0, customFields: { version: "V4" }, payloadJson: { large: "x".repeat(10000) } };
    const detail = parsePtraceWorkitemDetail(raw);
    expect(detail.parentId).toBe("10");
    expect(detail.cycleBusinessSeconds).toBe(0);
    expect(detail.rawFields).toEqual(raw);
    expect(parsePtraceWorkitem(raw)).not.toHaveProperty("rawFields");
    expect(JSON.stringify(parsePtraceWorkitem(raw)).length).toBeLessThan(200);
  });

  it("loads nested comments with complete metadata and validates their workitem identity", async () => {
    const raw = [{ id: "c1", workitemId: "1", content: "根评论", origin: 0, children: [{ id: "c2", workitemId: "1", content: "回复", parentId: "c1" }] }];
    callToolMock.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify(raw) }] });
    const comments = await loadPtraceWorkitemComments("1");
    expect(comments[0].children[0].children).toEqual([]);
    expect(comments[0].rawFields.origin).toBe(0);
    expect(callToolMock).toHaveBeenCalledExactlyOnceWith({ name: "ptrace_workitem_comments", arguments: { id: "1" } });
    expect(closeMock).toHaveBeenCalledTimes(1);
    callToolMock.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify([{ ...raw[0], workitemId: "other" }]) }] });
    await expect(loadPtraceWorkitemComments("1")).rejects.toThrow("评论与当前工单不一致");
    expect(closeMock).toHaveBeenCalledTimes(2);
  });

  it("keeps activities available when reference status lookup fails", async () => {
    callToolMock.mockImplementation(async ({ name }) => {
      if (name === "ptrace_workitem_statuses") throw new Error("statuses unavailable");
      return { content: [{ type: "text", text: JSON.stringify([{ id: "a", eventType: "status_changed", toValue: { statusId: "9" }, metadata: { note: "source" } }]) }] };
    });
    const feed = await loadPtraceWorkitemActivities("1", "2");
    expect(feed.items[0].toValue).toEqual({ statusId: "9" });
    expect(feed.items[0].rawFields.metadata).toEqual({ note: "source" });
    expect(feed.statuses).toEqual([]);
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  describe("full and incremental workitem sync", () => {
    interface FixtureRow { id: string; productId: string; subject: string; typeId?: string; open: boolean }
    const text = (value: unknown) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
    const row = (id: string, productId: string, subject: string, open: boolean, typeId = "t1"): FixtureRow => ({ id, productId, subject, typeId, open });

    const traffic = { inFlight: 0, peak: 0 };
    function mockServer(
      products: string[],
      rows: FixtureRow[],
      options: { failGet?: string; failOpenIds?: boolean; currentRows?: Record<string, FixtureRow> } = {},
    ) {
      traffic.inFlight = 0;
      traffic.peak = 0;
      callToolMock.mockImplementation(async (request) => {
        traffic.inFlight += 1;
        traffic.peak = Math.max(traffic.peak, traffic.inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          return respond(request);
        } finally {
          traffic.inFlight -= 1;
        }
      });
      function respond({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) {
        if (name === "ptrace_product_list") return text({ total: products.length, list: products.map((id) => ({ id, name: `项目 ${id}` })) });
        if (name === "ptrace_sprint_list") return text([]);
        if (name === "ptrace_workitem_statuses") return text([{ id: `${args.typeId}-s`, typeId: args.typeId, code: "todo", name: "待办" }]);
        if (name === "ptrace_workitem_get") {
          const found = options.currentRows?.[args.id as string] || rows.find((item) => item.id === args.id);
          if (!found || options.failGet === args.id) throw new Error("not found");
          return text(found);
        }
        if (name === "ptrace_workitem_list") {
          if (args.view === "summary" && options.failOpenIds) throw new Error("open ids failed");
          const matched = rows.filter((item) => item.productId === args.productId && (!args.openOnly || item.open));
          const start = ((args.pageNum as number) - 1) * (args.pageSize as number);
          const list = matched.slice(start, start + (args.pageSize as number));
          return text({ total: matched.length, list: args.view === "summary" ? list.map(({ id }) => ({ id })) : list });
        }
        throw new Error(`unexpected tool ${name}`);
      }
    }
    const listCalls = () => callToolMock.mock.calls
      .map(([request]) => request)
      .filter((request) => request.name === "ptrace_workitem_list");
    const fullListCalls = () => listCalls().filter((request) => request.arguments.view === "full" && !request.arguments.openOnly);

    const previous: PtracePayload = {
      products: [{ id: "A", name: "项目 A" }, { id: "B", name: "项目 B" }],
      workitems: [
        { id: "a1", productId: "A", subject: "a1 旧标题", typeId: "t1" },
        { id: "a2", productId: "A", subject: "a2 已完成", typeId: "t1" },
        { id: "a3", productId: "A", subject: "a3 进行中", typeId: "t1" },
        { id: "b1", productId: "B", subject: "b1 进行中", typeId: "t1" },
      ],
      workitemStatuses: [{ id: "t1-cached", typeId: "t1", code: "todo", name: "待办" }],
      syncedAt: "2026-12-01T01:00:00.000Z",
      fullSyncedAt: "2026-12-01T01:00:00.000Z",
      openWorkitemIds: ["a1", "a3", "b1"],
    };

    it("records the full-sync time and the ptrace open set during a full sync", async () => {
      mockServer(["A"], [row("a1", "A", "a1", true), row("a2", "A", "a2", false)]);

      const payload = await loadPtracePayload();

      expect(payload.workitems.map((item) => item.id)).toEqual(["a1", "a2"]);
      expect(payload.fullSyncedAt).toBe(payload.syncedAt);
      expect(payload.openWorkitemIds).toEqual(["a1"]);
      expect(callToolMock).toHaveBeenCalledWith({ name: "ptrace_workitem_list", arguments: { productId: "A", view: "summary", openOnly: true, pageNum: 1, pageSize: 500 } });
      expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it("reads the open set before the workitem rows and keeps full-sync concurrency at two requests per product", async () => {
      mockServer(["A", "B", "C"], [row("a1", "A", "a1", true), row("b1", "B", "b1", false), row("c1", "C", "c1", true)]);

      const payload = await loadPtracePayload();

      const calls = listCalls();
      const lastOpenIdCall = calls.map((request) => request.arguments.view).lastIndexOf("summary");
      const firstRowCall = calls.findIndex((request) => request.arguments.view === "full");
      expect(lastOpenIdCall).toBeLessThan(firstRowCall);
      expect(traffic.peak).toBeLessThanOrEqual(6);
      expect(payload.openWorkitemIds).toEqual(["a1", "c1"]);
    });

    it("completes a full sync with an unknown open set when the open IDs cannot be loaded", async () => {
      mockServer(["A"], [row("a1", "A", "a1", true)], { failOpenIds: true });

      const payload = await loadPtracePayload();

      expect(payload.workitems.map((item) => item.id)).toEqual(["a1"]);
      expect(payload.openWorkitemIds).toBeUndefined();
      expect(canSyncIncrementally(payload, new Date(payload.syncedAt))).toBe(false);
    });

    it("refreshes open rows, re-reads workitems that left the open set, and keeps closed rows", async () => {
      mockServer(["A", "B"], [
        row("a1", "A", "a1 新标题", true),
        row("a2", "A", "a2 已完成", false),
        row("a3", "A", "a3 刚完成", false),
        row("a4", "A", "a4 新工单", true, "t2"),
        row("b1", "B", "b1 进行中", true),
      ]);

      const payload = await loadPtracePayload(undefined, { incrementalFrom: previous });

      expect(payload.workitems.map((item) => [item.id, item.subject])).toEqual([
        ["a1", "a1 新标题"], ["a2", "a2 已完成"], ["a3", "a3 刚完成"], ["b1", "b1 进行中"], ["a4", "a4 新工单"],
      ]);
      expect(payload.openWorkitemIds).toEqual(["a1", "a4", "b1"]);
      expect(payload.fullSyncedAt).toBe(previous.fullSyncedAt);
      expect(payload.syncedAt).not.toBe(previous.syncedAt);
      expect(fullListCalls()).toEqual([]);
      expect(listCalls().every((request) => request.arguments.openOnly === true)).toBe(true);
      const getCalls = callToolMock.mock.calls.filter(([request]) => request.name === "ptrace_workitem_get");
      expect(getCalls.map(([request]) => request.arguments.id)).toEqual(["a3"]);
      const statusCalls = callToolMock.mock.calls.filter(([request]) => request.name === "ptrace_workitem_statuses");
      expect(statusCalls.map(([request]) => request.arguments.typeId)).toEqual(["t2"]);
      expect(payload.workitemStatuses?.map((status) => status.id)).toEqual(["t1-cached", "t2-s"]);
      expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it("re-reads open workitems of untracked products and keeps only those now in tracked products", async () => {
      const withMovedItem: PtracePayload = {
        ...previous,
        workitems: [...previous.workitems, { id: "b2", productId: "B", subject: "b2 进行中", typeId: "t1" }],
        openWorkitemIds: [...previous.openWorkitemIds!, "b2"],
      };
      mockServer(["A"], [
        row("a1", "A", "a1", true), row("a2", "A", "a2", false), row("a3", "A", "a3", true),
        row("b1", "B", "b1", true), row("b2", "A", "b2 迁到 A 后完成", false),
      ]);

      const payload = await loadPtracePayload(undefined, { incrementalFrom: withMovedItem });

      expect(payload.products.map((product) => product.id)).toEqual(["A"]);
      expect(payload.workitems.map((item) => [item.id, item.productId])).toEqual([["a1", "A"], ["a2", "A"], ["a3", "A"], ["b2", "A"]]);
      const getCalls = callToolMock.mock.calls.filter(([request]) => request.name === "ptrace_workitem_get");
      expect(getCalls.map(([request]) => request.arguments.id)).toEqual(["b1", "b2"]);
    });

    it("re-reads a workitem returned by more than one project's open list", async () => {
      mockServer(["B", "A"], [
        row("a1", "A", "a1", true), row("a3", "A", "a3", true), row("b1", "B", "b1", true),
        row("m1", "A", "m1 迁移前", true), row("m1", "B", "m1 迁移前", true),
      ], { currentRows: { m1: row("m1", "B", "m1 迁到 B", true) } });

      const payload = await loadPtracePayload(undefined, { incrementalFrom: previous });

      expect(payload.workitems.filter((item) => item.id === "m1").map((item) => [item.productId, item.subject])).toEqual([["B", "m1 迁到 B"]]);
      const getCalls = callToolMock.mock.calls.filter(([request]) => request.name === "ptrace_workitem_get");
      expect(getCalls.map(([request]) => request.arguments.id)).toEqual(["m1"]);
    });

    it("runs a full sync when the scheduled sync needs interactive authorization", async () => {
      connectMock.mockImplementationOnce((async (onAuthorizationStarted?: () => void) => {
        onAuthorizationStarted?.();
        return { client: { callTool: callToolMock, close: closeMock } };
      }) as never);
      mockServer(["A", "B"], [row("a1", "A", "a1", true), row("a2", "A", "a2", false), row("a3", "A", "a3", false), row("b1", "B", "b1", true)]);
      const authorizationStarted = vi.fn();

      const payload = await loadPtracePayload(authorizationStarted, { incrementalFrom: previous });

      expect(authorizationStarted).toHaveBeenCalledTimes(1);
      expect(fullListCalls().map((request) => request.arguments.productId)).toEqual(["A", "B"]);
      expect(payload.fullSyncedAt).toBe(payload.syncedAt);
      expect(payload.workitems.map((item) => item.id)).toEqual(["a1", "a2", "a3", "b1"]);
    });

    it.each([
      ["a new tracked product appears", ["A", "B", "C"], {}, previous],
      ["a re-read fails", ["A", "B"], { failGet: "a3" }, previous],
      ["more than 20 workitems left the open set", ["A", "B"], {}, {
        ...previous,
        openWorkitemIds: [...previous.openWorkitemIds!, ...Array.from({ length: 20 }, (_, index) => `gone-${index}`)],
      }],
      ["the previous payload has no open set", ["A", "B"], {}, { ...previous, openWorkitemIds: undefined }],
    ] as Array<[string, string[], { failGet?: string }, PtracePayload]>)("runs a full sync when %s", async (_case, products, options, incrementalFrom) => {
      mockServer([...products], [
        row("a1", "A", "a1", true), row("a2", "A", "a2", false), row("a3", "A", "a3", false), row("b1", "B", "b1", true), row("c1", "C", "c1", true),
      ], options);

      const payload = await loadPtracePayload(undefined, { incrementalFrom });

      expect(fullListCalls().map((request) => request.arguments.productId)).toEqual([...products]);
      expect(payload.fullSyncedAt).toBe(payload.syncedAt);
      expect(payload.workitems.map((item) => item.id).sort()).toEqual(["a1", "a2", "a3", "b1", "c1"].filter((id) => products.includes(id[0].toUpperCase())));
      expect(closeMock).toHaveBeenCalledTimes(1);
    });

    it("allows incremental refresh only after a full sync on the same local day", () => {
      const fullSyncedAt = new Date(2026, 11, 1, 9, 0).toISOString();
      const synced: PtracePayload = { products: [], workitems: [], syncedAt: fullSyncedAt, fullSyncedAt, openWorkitemIds: [] };
      expect(canSyncIncrementally(synced, new Date(2026, 11, 1, 18, 0))).toBe(true);
      expect(canSyncIncrementally(synced, new Date(2026, 11, 2, 9, 0))).toBe(false);
      expect(canSyncIncrementally({ ...synced, fullSyncedAt: undefined }, new Date(2026, 11, 1, 10, 0))).toBe(false);
      expect(canSyncIncrementally(null, new Date(2026, 11, 1, 10, 0))).toBe(false);
    });
  });

  it("loads every child page and retains children when the parent is inaccessible", async () => {
    callToolMock.mockImplementation(async ({ name, arguments: args }) => {
      if (name === "ptrace_workitem_get") throw new Error("parent outside scope");
      return { content: [{ type: "text", text: JSON.stringify({ total: 2, list: [{ id: String(args.pageNum), productId: "201", subject: `子工单 ${args.pageNum}` }] }) }] };
    });
    const relations = await loadPtraceWorkitemRelations("5059", "201", "10");
    expect(relations.parentError).toBe(true);
    expect(relations.childrenError).toBe(false);
    expect(relations.children.map((child) => child.id)).toEqual(["1", "2"]);
    expect(callToolMock).toHaveBeenCalledWith({ name: "ptrace_workitem_list", arguments: { productId: "201", parentId: "5059", view: "summary", pageNum: 2, pageSize: 100 } });
    expect(closeMock).toHaveBeenCalledTimes(1);
  });
  it("allows the ptrace MCP origin in the Tauri HTTP capability", () => {
    const capabilityUrl = new URL("../../src-tauri/capabilities/default.json", import.meta.url);
    const capability = JSON.parse(readFileSync(capabilityUrl, "utf8")) as {
      permissions: Array<string | { identifier: string; allow?: Array<{ url: string }> }>;
    };
    const httpPermission = capability.permissions.find(
      (permission) => typeof permission !== "string" && permission.identifier === "http:default",
    );

    expect(httpPermission).toEqual({
      identifier: "http:default",
      allow: [{ url: "https://mcp-prod.ptrace.cfd/**" }],
    });
  });

  it("keeps useful Tauri promise rejection messages", () => {
    expect(dashboardErrorMessage("url not allowed on the configured scope")).toBe(
      "url not allowed on the configured scope",
    );
  });

  it("permits the verified upload origin for images while keeping the HTTP capability scoped to MCP", () => {
    const config = JSON.parse(readFileSync(new URL("../../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
    const images = config.app.security.csp.split(";").map((directive: string) => directive.trim())
      .find((directive: string) => directive.startsWith("img-src "));
    expect(images.split(/\s+/)).toEqual(["img-src", "'self'", "asset:", "data:", "https://ptrace-prod-uploads.ptrace.cfd"]);
  });

  it("preserves attachment metadata and normalizes string file sizes", () => {
    const item = parsePtraceWorkitem({
      id: "5059", productId: "201", subject: "附件解析测试",
      attachments: [{
        id: "169", filename: "screenshot.jpeg",
        url: "https://ptrace-prod-uploads.ptrace.cfd/test/screenshot.jpeg",
        mimeType: "image/jpeg", fileSize: "65518", isDeleted: 0, syncAttempts: 8,
      }],
    });
    expect(item.attachments?.[0]).toEqual({
      id: "169", filename: "screenshot.jpeg",
      url: "https://ptrace-prod-uploads.ptrace.cfd/test/screenshot.jpeg",
      mimeType: "image/jpeg", fileSize: 65518, isDeleted: 0,
    });
    expect(parsePtraceWorkitem({ id: "1", productId: "201", subject: "列表数据" }).attachments).toBeUndefined();
  });

  it("loads one workitem through the read-only detail tool and closes its session", async () => {
    callToolMock.mockResolvedValue({ content: [{ type: "text", text: JSON.stringify({
      id: "5059", productId: "201", subject: "工单详情", attachments: [],
    }) }] });
    expect((await loadPtraceWorkitem("5059")).attachments).toEqual([]);
    expect(callToolMock).toHaveBeenCalledExactlyOnceWith({ name: "ptrace_workitem_get", arguments: { id: "5059" } });
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("closes the detail session on failure and rejects a mismatched workitem", async () => {
    callToolMock.mockRejectedValueOnce(new Error("offline"));
    await expect(loadPtraceWorkitem("5059")).rejects.toThrow("offline");
    expect(closeMock).toHaveBeenCalledTimes(1);
    callToolMock.mockResolvedValueOnce({ content: [{ type: "text", text: JSON.stringify({
      id: "5060", productId: "201", subject: "其他工单",
    }) }] });
    await expect(loadPtraceWorkitem("5059")).rejects.toThrow("ptrace 返回的工单与当前工单不一致");
    expect(closeMock).toHaveBeenCalledTimes(2);
  });

  it("requires an existing session before requesting attachment details", async () => {
    hasSessionMock.mockResolvedValueOnce(false);
    await expect(loadPtraceWorkitem("5059")).rejects.toThrow("请先连接 ptrace");
    expect(connectMock).not.toHaveBeenCalled();
  });

  it("normalizes decimal effort values returned by ptrace", () => {
    expect(parsePtraceWorkitem({
      id: "2333",
      productId: "189",
      subject: "测试工单",
      estimatedHours: "1.50",
    }).estimatedHours).toBe(1.5);
  });

  it("keeps parent and child sprint fields returned by ptrace", () => {
    const item = parsePtraceWorkitem({
      id: "2687",
      productId: "189",
      subject: "迭代层级测试",
      sprintId: "248",
      sprintName: "P2 UGC平台",
      sprintParentId: "78",
      sprintParentName: "1.0.0",
    });

    expect(item.sprintParentId).toBe("78");
    expect(item.sprintParentName).toBe("1.0.0");
    expect(item.sprintId).toBe("248");
    expect(item.sprintName).toBe("P2 UGC平台");
  });

  it("strips unmodeled ptrace fields before workitems enter the local cache", () => {
    const item = parsePtraceWorkitem({
      id: "2688",
      productId: "189",
      subject: "缓存边界测试",
      description: "详情页仍需保留的内容",
      payloadJson: "x".repeat(100_000),
      fieldMeta: { duplicated: true },
    });

    expect(item.description).toBe("详情页仍需保留的内容");
    expect(item).not.toHaveProperty("payloadJson");
    expect(item).not.toHaveProperty("fieldMeta");
    expect(JSON.stringify(item).length).toBeLessThan(1_000);
  });
});
