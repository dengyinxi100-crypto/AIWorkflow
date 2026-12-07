import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { validateRunStartInput, validateWorkflowAttachments } from "../src/shared/attachment-validation";
import {
  buildAttachmentContext,
  requirementWithAttachments,
  type RunAttachment,
} from "../src/shared/attachments";
import { prepareRunAttachments } from "../src/main/run-attachments";

const tempDirectories: string[] = [];

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "aiworkflow-attachments-"));
  tempDirectories.push(directory);
  return directory;
}

const TINY_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

after(() => {
  while (tempDirectories.length > 0) {
    rmSync(tempDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("首页附件校验", () => {
  it("接受文件、图片、网页并补齐默认字段", () => {
    const attachments = validateWorkflowAttachments([
      { kind: "file", name: "需求.md", source: "E:\\docs\\需求.md", size: 128, excerpt: "做一个看板" },
      { kind: "image", name: "截图.png", dataUrl: `data:image/png;base64,${TINY_PNG}` },
      { kind: "url", name: "参考站", source: "https://example.com/a?b=1" },
    ]);

    assert.equal(attachments.length, 3);
    assert.equal(attachments[0]?.kind, "file");
    assert.equal(attachments[1]?.mime, "image/*");
    assert.equal(attachments[2]?.size, 0);
    assert.equal(attachments[2]?.mime, "text/html");
  });

  it("保留附件进入启动入参，而不是被静默丢弃", () => {
    const input = validateRunStartInput({
      projectName: "附件测试",
      requirement: "按附件推进",
      attachments: [{ kind: "file", name: "brief.md", source: "E:\\brief.md", excerpt: "内容" }],
    });
    assert.equal(input.attachments?.length, 1);
    assert.equal(input.attachments?.[0]?.name, "brief.md");
  });

  it("拒绝超过 6 个、类型非法、缺来源的附件", () => {
    const seven = Array.from({ length: 7 }, (_, index) => ({
      kind: "file",
      name: `f${index}.md`,
      source: `E:\\f${index}.md`,
    }));
    assert.throws(() => validateWorkflowAttachments(seven), /最多添加 6 个/);
    assert.throws(() => validateWorkflowAttachments([{ kind: "video", name: "x" }]), /附件类型无效/);
    assert.throws(
      () => validateWorkflowAttachments([{ kind: "url", name: "内网", source: "http://127.0.0.1/a" }]),
      /网页地址无效/,
    );
    assert.throws(() => validateWorkflowAttachments([{ kind: "file", name: "空文件" }]), /缺少路径或内容/);
  });

  it("图片只接受常见格式的 data URL", () => {
    assert.throws(
      () => validateWorkflowAttachments([{ kind: "image", name: "x.svg", dataUrl: "data:image/svg+xml;base64,AAA" }]),
      /只支持 PNG/,
    );
    assert.throws(
      () => validateWorkflowAttachments([{ kind: "image", name: "x.png", dataUrl: "data:text/plain;base64,AAA" }]),
      /只支持 PNG/,
    );
  });
});

describe("附件提示词上下文", () => {
  const attachments: RunAttachment[] = [
    {
      id: "a1",
      kind: "file",
      name: "需求.md",
      source: "E:\\docs\\需求.md",
      size: 2048,
      mime: "text/markdown",
      excerpt: "必须支持拖动上传",
    },
    {
      id: "a2",
      kind: "url",
      name: "竞品首页",
      source: "https://example.com",
      size: 0,
      mime: "text/html",
      excerpt: "竞品提供批量导入。",
    },
    {
      id: "a3",
      kind: "image",
      name: "参考图.png",
      source: "E:\\docs\\参考图.png",
      size: 1024,
      mime: "image/png",
      excerpt: "",
    },
  ];

  it("包含文件摘录、网页正文与图片边界说明", () => {
    const context = buildAttachmentContext(attachments);
    assert.match(context, /\[文件\] 需求\.md/);
    assert.match(context, /必须支持拖动上传/);
    assert.match(context, /\[网页\] 竞品首页（https:\/\/example\.com）/);
    assert.match(context, /竞品提供批量导入/);
    assert.match(context, /\[图片\] 参考图\.png/);
    assert.match(context, /模型看不到像素/);
  });

  it("把附件上下文追加到需求原文，没有附件时保持原文", () => {
    const merged = requirementWithAttachments("做一个系统", attachments);
    assert.ok(merged.startsWith("做一个系统"));
    assert.match(merged, /用户附加的参考资料/);
    assert.equal(requirementWithAttachments("做一个系统", []), "做一个系统");
    assert.equal(requirementWithAttachments("做一个系统", undefined), "做一个系统");
  });
});

describe("运行附件落盘", () => {
  it("文本文件抽取内容，剪贴板图片写入运行目录，网页保留地址", () => {
    const directory = tempDirectory();
    const textPath = join(directory, "需求.md");
    writeFileSync(textPath, "第一行需求\n第二行验收", "utf8");

    const prepared = prepareRunAttachments(
      [
        { kind: "file", name: "需求.md", source: textPath, size: 1, mime: "text/markdown" },
        {
          kind: "image",
          name: "截图.png",
          dataUrl: `data:image/png;base64,${TINY_PNG}`,
          preview: "data:image/jpeg;base64,AAAA",
        },
        { kind: "url", name: "参考", source: "https://example.com", excerpt: "网页正文" },
      ],
      { runId: "run-attachment-test", directory },
    );

    assert.equal(prepared.length, 3);
    const file = prepared[0]!;
    assert.match(file.excerpt, /第一行需求/);
    assert.ok(file.size > 0, "应从磁盘回填文件大小");

    const image = prepared[1]!;
    assert.ok(image.source.includes("run-attachment-test"), `图片应写入运行目录：${image.source}`);
    assert.equal(image.mime, "image/png");
    assert.ok(image.size > 0);
    assert.deepEqual(Array.from(readFileSync(image.source)).slice(0, 4), [0x89, 0x50, 0x4e, 0x47]);
    assert.equal(image.preview, "data:image/jpeg;base64,AAAA");

    const url = prepared[2]!;
    assert.equal(url.source, "https://example.com");
    assert.equal(url.excerpt, "网页正文");
  });

  it("读取失败不阻断启动，只记录说明", () => {
    const directory = tempDirectory();
    const prepared = prepareRunAttachments(
      [{ kind: "file", name: "缺失.md", source: "E:\\not-exists\\缺失.md" }],
      { runId: "run-missing", directory },
    );
    assert.equal(prepared.length, 1);
    assert.match(prepared[0]?.note ?? "", /路径不存在|无法访问/);
    assert.equal(prepared[0]?.excerpt, "");
  });
});
