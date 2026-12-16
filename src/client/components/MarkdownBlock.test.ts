// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vite-plus/test";
import MarkdownBlock from "./MarkdownBlock.vue";

describe("MarkdownBlock sanitization", () => {
  it("preserves task state, code, images and tables without interactive controls", () => {
    const text = [
      "- [x] Done",
      "- [ ] Open",
      "",
      "| A | B |",
      "| --- | --- |",
      "| **strong** | *em* |",
      "",
      "![image](/fixture.jpg)",
      "",
      "```html",
      "<input>",
      "```",
    ].join("\n");
    const wrapper = mount(MarkdownBlock, { props: { text } });
    expect(wrapper.findAll("li").map((item) => item.text())).toEqual(["☑ Done", "☐ Open"]);
    expect(wrapper.find("input").exists()).toBe(false);
    expect(wrapper.find("table td strong").text()).toBe("strong");
    expect(wrapper.find("img").attributes("src")).toBe("/fixture.jpg");
    expect(wrapper.find("pre code").text()).toBe("<input>");
  });
  it("strips style tags, inline style attributes, and form controls while preserving markdown", () => {
    const input = [
      "# Heading",
      "",
      "Paragraph with [link](https://example.com) and `code`.",
      "",
      "<style>body { display: none; }</style>",
      '<div style="position:fixed;inset:0">overlay</div>',
      '<form action="https://evil.example"><input name="x"><textarea>y</textarea><select><option>z</option></select><button>Submit</button></form>',
    ].join("\n");
    const wrapper = mount(MarkdownBlock, { props: { text: input } });
    expect(wrapper.find("style").exists()).toBe(false);
    expect(wrapper.find("form").exists()).toBe(false);
    expect(wrapper.find("input").exists()).toBe(false);
    expect(wrapper.find("button").exists()).toBe(false);
    expect(wrapper.find("textarea").exists()).toBe(false);
    expect(wrapper.find("select").exists()).toBe(false);
    expect(wrapper.find("[style]").exists()).toBe(false);
    expect(wrapper.find("h1").text()).toBe("Heading");
    expect(wrapper.find("a").attributes("href")).toBe("https://example.com");
    expect(wrapper.find("code").text()).toBe("code");
  });
});
