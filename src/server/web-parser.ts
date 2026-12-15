import { parentPort, workerData } from "node:worker_threads";
import type { WebSearchResultItem } from "./web-search";

type Bytes = Uint8Array<ArrayBuffer>;
export type WebParserJob =
  | { kind: "pdf"; data: Bytes }
  | { kind: "text"; data: Bytes }
  | { kind: "brave"; data: Bytes; count: number }
  | { kind: "html"; data: Bytes | string; url: string; maxBytes: number };

const MAX_PDF_PAGES = 250;
const MAX_PDF_IMAGE_PIXELS = 16_777_216;
const MAX_PDF_TEXT_CHARACTERS = 2_000_000;

async function extractPdf(data: Bytes): Promise<string> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(data, {
    maxImageSize: MAX_PDF_IMAGE_PIXELS,
    verbosity: 0,
  });
  try {
    if (pdf.numPages > MAX_PDF_PAGES) {
      throw new Error("PDF exceeds the " + MAX_PDF_PAGES + "-page limit");
    }

    let text = "";
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
      const page = await pdf.getPage(pageNumber);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str + (item.hasEOL ? "\n" : "");
        if (text.length > MAX_PDF_TEXT_CHARACTERS) {
          throw new Error("PDF text exceeds the " + MAX_PDF_TEXT_CHARACTERS + "-character limit");
        }
      }
      if (pageNumber < pdf.numPages) text += "\n";
    }

    text = text
      .replace(/[^\S\n]+/g, " ")
      .replace(/ ?\n ?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return text || "Could not extract text from this PDF.";
  } finally {
    await pdf.loadingTask.destroy();
  }
}

async function extractReadableContent(html: string, url: string): Promise<string> {
  const { Readability } = await import("@mozilla/readability");
  const { JSDOM } = await import("jsdom");
  const { default: TurndownService } = await import("turndown");
  const { gfm } = await import("turndown-plugin-gfm");

  function htmlToMarkdown(html: string): string {
    const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced" });
    turndown.use(gfm);
    turndown.addRule("removeEmptyLinks", {
      filter: (node: Node) => node.nodeName === "A" && !node.textContent?.trim(),
      replacement: () => "",
    });
    return turndown
      .turndown(html)
      .replace(/\[\\?\[\s*\\?\]\]\([^)]*\)/g, "")
      .replace(/ +/g, " ")
      .replace(/\s+,/g, ",")
      .replace(/\s+\./g, ".")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  class ArticleReadability extends Readability<HTMLElement> {
    // Readability 0.6 removes the first fuzzy title match anywhere in the body.
    // Keep those headings and deduplicate only a leading exact match below.
    _headerDuplicatesTitle(): boolean {
      return false;
    }
  }

  const dom = new JSDOM(html, { url });
  const article = new ArticleReadability(dom.window.document, {
    serializer: (node) => node as HTMLElement,
  }).parse();

  if (article?.content) {
    if (article.title) removeLeadingTitle(article.content, article.title);
    const title = article.title ? `# ${article.title}\n\n` : "";
    return `${title}${htmlToMarkdown(article.content.innerHTML)}`.trim();
  }

  const fallbackDoc = new JSDOM(html, { url });
  const body = fallbackDoc.window.document;
  body
    .querySelectorAll("script, style, noscript, nav, header, footer, aside")
    .forEach((el: Element) => el.remove());

  const title = body.querySelector("title")?.textContent?.trim();
  const main = body.querySelector("main, article, [role='main'], .content, #content") || body.body;
  const text = main?.innerHTML || "";
  if (text.trim().length > 100) {
    const heading = title ? `# ${title}\n\n` : "";
    return `${heading}${htmlToMarkdown(text)}`.trim();
  }

  return "Could not extract readable content from this page.";
}

function normalizeHeading(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function removeLeadingTitle(content: HTMLElement, title: string): void {
  const heading = content.querySelector("h1, h2");
  if (!heading || normalizeHeading(heading.textContent) !== normalizeHeading(title)) return;

  const beforeHeading = content.ownerDocument.createRange();
  beforeHeading.selectNodeContents(content);
  beforeHeading.setEndBefore(heading);
  if (!beforeHeading.toString().trim()) heading.remove();
}

function isUsefulContent(content: string): boolean {
  if (
    content === "Could not extract readable content from this page." ||
    content.startsWith("Error:") ||
    content.startsWith("(HTTP ")
  ) {
    return false;
  }

  const withoutHeading = content.replace(/^# .*\n+/, "").trim();
  return withoutHeading.length >= 40;
}

function braveResults(text: string, count: number): WebSearchResultItem[] {
  const data = JSON.parse(text) as {
    web?: {
      results?: Array<{
        title?: string;
        url?: string;
        description?: string;
        age?: string;
        page_age?: string;
      }>;
    };
  };

  return (data.web?.results ?? []).slice(0, count).map((result) => ({
    title: result.title || "",
    link: result.url || "",
    snippet: result.description || "",
    age: result.age || result.page_age || "",
  }));
}

async function parse(job: WebParserJob) {
  if (job.kind === "pdf") return extractPdf(job.data);
  const text = typeof job.data === "string" ? job.data : new TextDecoder().decode(job.data);
  if (job.kind === "text") return text;
  if (job.kind === "brave") return braveResults(text, job.count);

  const content = await extractReadableContent(text, job.url);
  if (Buffer.byteLength(content) > job.maxBytes) {
    throw new Error(`Extracted Markdown exceeds the ${job.maxBytes / 1024 / 1024} MiB size limit`);
  }
  return isUsefulContent(content) ? content : null;
}

parentPort!.postMessage(await parse(workerData));
