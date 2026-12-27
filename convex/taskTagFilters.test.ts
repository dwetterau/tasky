import { convexTest } from "convex-test";
import { describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { handleReadTasksTool } from "./mcp";
import schema from "./schema";
import { modules } from "./test.setup";

const userId = "user-1";

async function setup() {
  const t = convexTest(schema, modules);
  const tagRootId = await t.run(async (ctx) => {
    const insertTag = (
      name: string,
      parentId: Id<"tags"> | null = null,
      childrenRecursive: Id<"tags">[] = [],
      owner = userId
    ) => ctx.db.insert("tags", { userId: owner, name, parentId, childrenRecursive });

    const work = await insertTag("Work");
    const project = await insertTag("Project", work);
    await ctx.db.patch(work, { childrenRecursive: [project] });
    await insertTag("Home");
    await insertTag("Private", null, [], "user-2");
    return work;
  });

  for (const [content, tagNames] of [
    ["untagged report", []],
    ["home report", ["Home"]],
    ["work report", ["Work"]],
    ["project report", ["Project"]],
    ["shared chore", ["Home", "Project"]],
  ] as const) {
    await t.mutation(internal.tasks.createFromMcp, {
      userId,
      content,
      tagNames: [...tagNames],
    });
  }

  const read = async (args: {
    excludeTags?: string[];
    filterTag?: string;
    searchQuery?: string;
    tagRootId?: Id<"tags">;
  }) =>
    (await t.query(internal.tasks.listForMcp, { userId, ...args }))
      .map((task) => task.content)
      .sort();
  return { read, tagRootId };
}

describe("excludeTags", () => {
  it("leaves out the tag and its descendants but keeps untagged tasks", async () => {
    const { read } = await setup();
    expect(await read({ excludeTags: [" work "] })).toEqual([
      "home report",
      "untagged report",
    ]);
    expect(await read({ excludeTags: ["Project"] })).toEqual([
      "home report",
      "untagged report",
      "work report",
    ]);
  });

  it("leaves out tasks with any of several tags", async () => {
    const { read } = await setup();
    expect(await read({ excludeTags: ["Home", "Project"] })).toEqual([
      "untagged report",
      "work report",
    ]);
  });

  it("combines with filterTag, search, and the token's tag scope", async () => {
    const { read, tagRootId } = await setup();
    expect(await read({ filterTag: "Work", excludeTags: ["Project"] })).toEqual([
      "work report",
    ]);
    expect(await read({ searchQuery: "report", excludeTags: ["Work"] })).toEqual([
      "home report",
      "untagged report",
    ]);
    expect(await read({ tagRootId, excludeTags: ["Home"] })).toEqual([
      "project report",
      "work report",
    ]);
  });

  it("does nothing when empty", async () => {
    const { read } = await setup();
    expect(await read({ excludeTags: [] })).toHaveLength(5);
  });

  it("rejects partial, unknown, and other users' tag names", async () => {
    const { read } = await setup();
    for (const name of ["Wor", "Missing", "Private"]) {
      await expect(read({ excludeTags: [name] })).rejects.toThrow(
        `Tag not found: "${name}"`
      );
    }
    await expect(
      read({ filterTag: "zzz", excludeTags: ["Missing"] })
    ).rejects.toThrow("Tag not found");
  });
});

describe("readTasks excludeTags argument", () => {
  const scopes = { scopes: new Set(["tasks:read"]) };

  it("passes tag names to the query", async () => {
    const list = vi.fn(async () => []);
    await handleReadTasksTool(list, 1, userId, scopes, { excludeTags: ["Work"] });
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ userId, excludeTags: ["Work"] })
    );
  });

  it.each(["Work", [""], [1]])("rejects malformed value %j", async (excludeTags) => {
    const list = vi.fn(async () => []);
    const response = await handleReadTasksTool(list, 1, userId, scopes, { excludeTags });
    expect((await response.json()).error).toEqual({
      code: -32602,
      message: "excludeTags must be an array of non-empty tag names",
    });
    expect(list).not.toHaveBeenCalled();
  });
});
