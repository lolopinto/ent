import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { buildContext, buildFetchContext } from "../auth";
import { isRequestContext, type Context } from "../index";
import { IDViewer } from "./viewer";

test("request context narrowing accepts built-in and custom Node contexts", async () => {
  const request = new IncomingMessage(new Socket());
  const response = new ServerResponse(request);
  expect(isRequestContext(await buildContext(request, response))).toBe(true);

  const viewer = new IDViewer("1");
  const custom = {
    getViewer: () => viewer,
    request,
    response,
    async authViewer() {},
    async logout() {},
  };
  const context: Context<IDViewer> = custom;
  if (!isRequestContext(context)) {
    throw new Error("expected the custom Node request context");
  }
  const current: IDViewer = context.getViewer();
  expect(current).toBe(viewer);
  expect(context.response).toBe(response);
});

test("a viewer, auth methods or a Fetch request do not imply a Node context", async () => {
  const fetch = await buildFetchContext(new Request("https://example.com"));
  const request = new IncomingMessage(new Socket());
  const response = new ServerResponse(request);
  const minimal = { getViewer: () => fetch.getViewer() };
  expect(isRequestContext(minimal)).toBe(false);
  expect(isRequestContext(fetch)).toBe(false);
  const missingAuth = { ...minimal, request, response };
  expect(isRequestContext(missingAuth)).toBe(false);
  const missingLogout = { ...missingAuth, async authViewer() {} };
  expect(isRequestContext(missingLogout)).toBe(false);
  const auth = { ...missingLogout, async logout() {} };
  const wrongRequest = { ...auth, request: fetch.request };
  const wrongResponse = { ...auth, response: new Response() };
  expect(isRequestContext(wrongRequest)).toBe(false);
  expect(isRequestContext(wrongResponse)).toBe(false);
});
