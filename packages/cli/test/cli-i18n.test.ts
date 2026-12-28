import { BRAND } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { createCliProgram } from "../src/bin.js";

describe("CLI i18n", () => {
  it("renders English CLI help by default", () => {
    const program = createCliProgram({ locale: "en" });
    const help = program.helpInformation();
    expect(help).toContain(`Manage the local ${BRAND.daemonBin} control plane`);
    expect(help).toContain("Output raw JSON");
    expect(help).toContain("--lang <locale>");
  });

  it("renders Simplified Chinese CLI help when locale is zh-CN or --lang zh-CN is passed", () => {
    const program = createCliProgram({ argv: ["node", "vael", "--lang", "zh-CN", "--help"] });
    const help = program.helpInformation();
    expect(help).toContain(`管理本地 ${BRAND.daemonBin} 控制平面`);
    expect(help).toContain("输出原始 JSON");
    expect(help).toContain("管理任务容器与仓库挂载");

    const taskCmd = program.commands.find((c) => c.name() === "task");
    expect(taskCmd?.helpInformation()).toContain("列出任务");
  });
});
