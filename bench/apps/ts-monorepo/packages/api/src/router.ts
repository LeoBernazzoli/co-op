import type { Handler, Request, Response } from './http';

export class Router {
  private readonly routes: { method: string; pattern: RegExp; handler: Handler }[] = [];

  add(method: string, path: string, handler: Handler): this {
    this.routes.push({ method, pattern: new RegExp(`^${path.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });
    return this;
  }

  handle(request: Request): Response {
    for (const { method, pattern, handler } of this.routes) {
      const match = method === request.method ? pattern.exec(request.path) : null;
      if (match) return handler({ ...match.groups }, request.body);
    }
    return { status: 404, body: { error: `no route for ${request.method} ${request.path}` } };
  }
}
