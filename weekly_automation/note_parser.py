"""Zotero HTML 笔记无损转 Markdown（保留 LaTeX 公式、截图附件与结构）。"""

from __future__ import annotations

import dataclasses
import html
from html.parser import HTMLParser
import pathlib
import re
from typing import Callable

IMAGE_EXTENSIONS = (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".svg")
SAFE_ATTACHMENT_KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,32}$")


@dataclasses.dataclass
class NoteImageRef:
    """笔记中引用的 Zotero 图片附件。"""

    attachment_key: str
    source_path: pathlib.Path | None
    filename: str
    alt: str = ""


@dataclasses.dataclass
class ParsedNote:
    """HTML 笔记转换结果。"""

    markdown: str
    images: list[NoteImageRef]
    effective_chars: int


def is_safe_attachment_key(key: str) -> bool:
    """校验 Zotero 附件 key，阻断路径穿越字符。"""
    return bool(SAFE_ATTACHMENT_KEY_RE.fullmatch((key or "").strip()))


def _is_within_dir(candidate: pathlib.Path, root_dir: pathlib.Path) -> bool:
    try:
        return candidate.resolve().is_relative_to(root_dir.resolve())
    except (OSError, ValueError):
        return False


def resolve_attachment_image_path(
    attachment_key: str,
    storage_dir: pathlib.Path | None = None,
    attachment_paths: dict[str, pathlib.Path] | None = None,
) -> pathlib.Path | None:
    """根据 data-attachment-key 安全查找 Zotero storage 目录下的真实图片文件。"""
    key = (attachment_key or "").strip()
    if not is_safe_attachment_key(key):
        return None

    if attachment_paths:
        mapped = attachment_paths.get(key)
        if mapped is not None and mapped.is_file() and mapped.suffix.lower() in IMAGE_EXTENSIONS:
            if storage_dir is None or _is_within_dir(mapped, storage_dir):
                return mapped.resolve()

    if storage_dir is not None:
        key_dir = storage_dir / key
        if not _is_within_dir(key_dir, storage_dir):
            return None
        if key_dir.is_dir():
            preferred = key_dir / "image.png"
            if preferred.is_file() and _is_within_dir(preferred, storage_dir):
                return preferred.resolve()
            candidates = sorted(
                (
                    p
                    for p in key_dir.iterdir()
                    if p.is_file()
                    and p.suffix.lower() in IMAGE_EXTENSIONS
                    and _is_within_dir(p, storage_dir)
                ),
                key=lambda p: p.name.lower(),
            )
            if candidates:
                return candidates[0].resolve()
    return None


def _clean_latex(raw_latex: str) -> str:
    """规范化 LaTeX 内容，避免出现重复的 $ 或 $$ 包裹。"""
    text = html.unescape(raw_latex or "").strip()
    if len(text) >= 4 and text.startswith("$$") and text.endswith("$$"):
        text = text[2:-2].strip()
    elif len(text) >= 2 and text.startswith("$") and text.endswith("$"):
        text = text[1:-1].strip()
    return text


def _has_class(attrs_map: dict[str, str], target: str) -> bool:
    cls = attrs_map.get("class", "")
    return target in cls.split()


class _ZoteroHTMLToMarkdownParser(HTMLParser):
    """基于标准库 HTMLParser 的 Zotero 笔记转换器。"""

    def __init__(
        self,
        storage_dir: pathlib.Path | None = None,
        attachment_paths: dict[str, pathlib.Path] | None = None,
        image_url_builder: Callable[[NoteImageRef], str] | None = None,
    ) -> None:
        super().__init__(convert_charrefs=True)
        self.storage_dir = storage_dir
        self.attachment_paths = attachment_paths or {}
        self.image_url_builder = image_url_builder

        self.parts: list[str] = []
        self.images: list[NoteImageRef] = []

        self._math_skip_depth = 0
        self._math_skip_tag: str | None = None
        self._in_math_pre_collect = False
        self._math_pre_buf: list[str] = []
        self._heading_level = 0
        self._heading_buf: list[str] = []
        self._in_pre = False
        self._pre_buf: list[str] = []
        self._in_inline_code = False
        self._inline_code_buf: list[str] = []
        self._blockquote_depth = 0
        self._list_stack: list[list[object]] = []  # [tag_name, counter]
        self._link_href_stack: list[str | None] = []
        self._link_text_buf: list[str] | None = None

        # 表格解析状态
        self._in_table = False
        self._table_rows: list[list[str]] = []
        self._current_row: list[str] | None = None
        self._current_cell: list[str] | None = None

    def _emit(self, text: str) -> None:
        if not text:
            return
        if self._current_cell is not None:
            self._current_cell.append(text)
        elif self._heading_level > 0:
            self._heading_buf.append(text)
        elif self._link_text_buf is not None:
            self._link_text_buf.append(text)
        elif self._in_pre:
            self._pre_buf.append(text)
        elif self._in_inline_code:
            self._inline_code_buf.append(text)
        else:
            self.parts.append(text)

    def _emit_math(self, latex: str, *, display: bool) -> None:
        if not latex:
            return
        if display and self._heading_level == 0 and self._current_cell is None:
            self._emit(f"\n\n$$\n{latex}\n$$\n\n")
        else:
            single_line = re.sub(r"\s*\n\s*", " ", latex)
            self._emit(f"${single_line}$")

    def _emit_block_sep(self) -> None:
        if self._current_cell is not None or self._heading_level > 0:
            return
        if self._blockquote_depth > 0:
            self.parts.append("\n" + "> " * self._blockquote_depth)
        else:
            self.parts.append("\n\n")

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attrs_map = {k.lower(): (v or "") for k, v in attrs}

        if self._math_skip_depth > 0:
            if tag == self._math_skip_tag:
                self._math_skip_depth += 1
            return

        if self._in_math_pre_collect:
            if tag == "br":
                self._math_pre_buf.append("\n")
            return

        if tag == "span":
            if "data-latex" in attrs_map:
                latex = _clean_latex(attrs_map.get("data-latex", ""))
                if latex:
                    is_display = attrs_map.get("data-display", "").strip().lower() in ("true", "1", "yes")
                    self._emit_math(latex, display=is_display)
                    self._math_skip_tag = "span"
                    self._math_skip_depth = 1
                # 当 data-latex 为空时绝不设置 skip_depth，防止误吞正文
                return
            return

        if tag == "pre":
            is_math_pre = _has_class(attrs_map, "math") or ("data-latex" in attrs_map)
            if is_math_pre:
                latex = _clean_latex(attrs_map.get("data-latex", ""))
                if latex:
                    self._emit_math(latex, display=True)
                    self._math_skip_tag = "pre"
                    self._math_skip_depth = 1
                else:
                    # Zotero 10 无 data-latex 的 <pre class="math">$$...$$</pre>
                    self._in_math_pre_collect = True
                    self._math_pre_buf = []
                return
            self._in_pre = True
            self._pre_buf = []
            return

        if tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._heading_level = int(tag[1])
            self._heading_buf = []
            return

        if tag == "p":
            if self._list_stack:
                return
            if self._blockquote_depth > 0:
                self.parts.append("\n" + "> " * self._blockquote_depth)
            else:
                self.parts.append("\n\n")
            return

        if tag == "br":
            if self._heading_level > 0 or self._current_cell is not None:
                self._emit(" ")
            elif self._blockquote_depth > 0:
                self._emit("\n" + "> " * self._blockquote_depth)
            else:
                self._emit("\n")
            return

        if tag == "hr":
            self.parts.append("\n\n---\n\n")
            return

        if tag == "blockquote":
            self._blockquote_depth += 1
            self.parts.append("\n\n" + "> " * self._blockquote_depth)
            return

        if tag in ("ul", "ol"):
            self._list_stack.append([tag, 0])
            if len(self._list_stack) == 1:
                self.parts.append("\n\n")
            else:
                self.parts.append("\n")
            return

        if tag == "li":
            indent = "  " * max(0, len(self._list_stack) - 1)
            prefix = "- "
            if self._list_stack:
                list_type, counter = self._list_stack[-1]
                counter_int = int(counter) + 1
                self._list_stack[-1][1] = counter_int
                if list_type == "ol":
                    prefix = f"{counter_int}. "
            bq = "> " * self._blockquote_depth if self._blockquote_depth > 0 else ""
            self.parts.append(f"\n{bq}{indent}{prefix}")
            return

        if tag == "code":
            if not self._in_pre:
                self._in_inline_code = True
                self._inline_code_buf = []
            return

        if tag in ("strong", "b"):
            if self._heading_level == 0 and not self._in_pre:
                self._emit("**")
            return

        if tag in ("em", "i"):
            if self._heading_level == 0 and not self._in_pre:
                self._emit("*")
            return

        if tag == "a":
            href = attrs_map.get("href", "").strip()
            self._link_href_stack.append(href or None)
            if self._heading_level == 0 and self._current_cell is None and self._link_text_buf is None:
                self._link_text_buf = []
            return

        if tag == "img":
            self._handle_image(attrs_map)
            return

        if tag == "table":
            self._in_table = True
            self._table_rows = []
            return
        if tag == "tr" and self._in_table:
            self._current_row = []
            return
        if tag in ("th", "td") and self._in_table and self._current_row is not None:
            self._current_cell = []
            return

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if self._math_skip_depth > 0:
            return
        tag_l = tag.lower()
        attrs_map = {k.lower(): (v or "") for k, v in attrs}
        if self._in_math_pre_collect:
            if tag_l == "br":
                self._math_pre_buf.append("\n")
            return
        if tag_l == "span" and "data-latex" in attrs_map:
            latex = _clean_latex(attrs_map.get("data-latex", ""))
            if latex:
                is_display = attrs_map.get("data-display", "").strip().lower() in ("true", "1", "yes")
                self._emit_math(latex, display=is_display)
            return
        if tag_l == "pre" and (_has_class(attrs_map, "math") or "data-latex" in attrs_map):
            latex = _clean_latex(attrs_map.get("data-latex", ""))
            if latex:
                self._emit_math(latex, display=True)
            return
        if tag_l == "img":
            self._handle_image(attrs_map)
        elif tag_l == "br":
            self.handle_starttag("br", attrs)
        elif tag_l == "hr":
            self.handle_starttag("hr", attrs)

    def _handle_image(self, attrs_map: dict[str, str]) -> None:
        att_key = attrs_map.get("data-attachment-key", "").strip()
        src = attrs_map.get("src", "").strip()
        alt = attrs_map.get("alt", "").strip()
        if not att_key and not src:
            return
        if att_key and not is_safe_attachment_key(att_key):
            # 拦截含路径穿越字符的非法 attachment key
            return

        resolved = (
            resolve_attachment_image_path(att_key, self.storage_dir, self.attachment_paths)
            if att_key
            else None
        )
        if resolved is not None:
            filename = resolved.name
        elif att_key:
            filename = f"{att_key}.png"
        else:
            filename = pathlib.Path(src).name or "image.png"

        ref = NoteImageRef(
            attachment_key=att_key,
            source_path=resolved,
            filename=filename,
            alt=alt,
        )
        self.images.append(ref)

        if self.image_url_builder is not None:
            url = self.image_url_builder(ref)
        elif att_key:
            url = f"zotero-image://{att_key}/{filename}"
        else:
            url = src
        label = alt or (f"附图-{att_key}" if att_key else "附图")
        if self._heading_level == 0 and self._current_cell is None:
            self._emit(f"\n\n![{label}]({url})\n\n")
        else:
            self._emit(f"![{label}]({url})")

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()

        if self._math_skip_depth > 0:
            if tag == self._math_skip_tag:
                self._math_skip_depth -= 1
                if self._math_skip_depth == 0:
                    self._math_skip_tag = None
            return

        if self._in_math_pre_collect:
            if tag == "pre":
                raw_math = "".join(self._math_pre_buf)
                self._in_math_pre_collect = False
                self._math_pre_buf = []
                latex = _clean_latex(raw_math)
                if latex:
                    self._emit_math(latex, display=True)
            return

        if tag in ("h1", "h2", "h3", "h4", "h5", "h6") and self._heading_level > 0:
            heading_text = re.sub(r"\s+", " ", "".join(self._heading_buf)).strip()
            level = self._heading_level
            self._heading_level = 0
            self._heading_buf = []
            if heading_text:
                self.parts.append(f"\n\n{'#' * level} {heading_text}\n\n")
            return

        if tag == "p":
            if not self._list_stack:
                self._emit_block_sep()
            return

        if tag == "blockquote":
            self._blockquote_depth = max(0, self._blockquote_depth - 1)
            self.parts.append("\n\n")
            return

        if tag in ("ul", "ol"):
            if self._list_stack:
                self._list_stack.pop()
            if not self._list_stack:
                self.parts.append("\n\n")
            return

        if tag == "pre":
            code_text = "".join(self._pre_buf).strip("\n")
            self._in_pre = False
            self._pre_buf = []
            if code_text:
                self.parts.append(f"\n\n```\n{code_text}\n```\n\n")
            return

        if tag == "code":
            if not self._in_pre and self._in_inline_code:
                code_text = "".join(self._inline_code_buf)
                self._in_inline_code = False
                self._inline_code_buf = []
                if code_text:
                    fence = "``" if "`" in code_text else "`"
                    self._emit(f"{fence}{code_text}{fence}")
            return

        if tag in ("strong", "b"):
            if self._heading_level == 0 and not self._in_pre:
                self._emit("**")
            return

        if tag in ("em", "i"):
            if self._heading_level == 0 and not self._in_pre:
                self._emit("*")
            return

        if tag == "a":
            href = self._link_href_stack.pop() if self._link_href_stack else None
            if self._link_text_buf is not None:
                text = "".join(self._link_text_buf).strip()
                self._link_text_buf = None
                if href and href.startswith(("http://", "https://")) and text:
                    self._emit(f"[{text}]({href})")
                elif text:
                    self._emit(text)
            return

        if tag in ("th", "td") and self._in_table and self._current_cell is not None and self._current_row is not None:
            cell_text = re.sub(r"\s+", " ", "".join(self._current_cell)).strip().replace("|", r"\|")
            self._current_row.append(cell_text)
            self._current_cell = None
            return

        if tag == "tr" and self._in_table and self._current_row is not None:
            if any(c for c in self._current_row):
                self._table_rows.append(self._current_row)
            self._current_row = None
            return

        if tag == "table" and self._in_table:
            self._in_table = False
            if self._table_rows:
                col_count = max(len(r) for r in self._table_rows)
                lines: list[str] = []
                for idx, row in enumerate(self._table_rows):
                    padded = row + [""] * (col_count - len(row))
                    lines.append("| " + " | ".join(padded) + " |")
                    if idx == 0:
                        lines.append("| " + " | ".join("---" for _ in range(col_count)) + " |")
                self.parts.append("\n\n" + "\n".join(lines) + "\n\n")
            self._table_rows = []
            return

    def handle_data(self, data: str) -> None:
        if self._math_skip_depth > 0:
            return
        if self._in_math_pre_collect:
            self._math_pre_buf.append(data)
            return
        if self._in_pre:
            self._pre_buf.append(data)
            return
        if not data:
            return
        if data.strip() == "":
            if self._heading_level > 0 or self._current_cell is not None:
                self._emit(" ")
            elif self.parts and not self.parts[-1].endswith(("\n", " ")):
                self._emit(" ")
            return
        cleaned = re.sub(r"[ \t\r\n]+", " ", data)
        self._emit(cleaned)

    def get_markdown(self) -> str:
        raw = "".join(self.parts)
        raw = re.sub(r"\*\*\s*\*\*", "", raw)
        lines = [line.rstrip() for line in raw.splitlines()]
        normalized = "\n".join(lines)
        normalized = re.sub(r"\n{3,}", "\n\n", normalized)
        return normalized.strip()


def effective_text_length(markdown: str) -> int:
    """计算 Markdown 笔记的有效字数（扣除图片语法、纯格式符号和空白）。"""
    if not markdown:
        return 0
    text = re.sub(r"!\[[^\]]*\]\([^)]+\)", "", markdown)
    text = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", text)
    text = re.sub(r"[#*`>\-_|~\s]+", "", text)
    return len(text)


def html_note_to_markdown(
    note_html: str,
    *,
    storage_dir: pathlib.Path | None = None,
    attachment_paths: dict[str, pathlib.Path] | None = None,
    image_url_builder: Callable[[NoteImageRef], str] | None = None,
) -> ParsedNote:
    """将单条 Zotero HTML 笔记无损转换为 Markdown，并提取图片附件清单。"""
    parser = _ZoteroHTMLToMarkdownParser(
        storage_dir=storage_dir,
        attachment_paths=attachment_paths,
        image_url_builder=image_url_builder,
    )
    parser.feed(note_html or "")
    parser.close()
    md = parser.get_markdown()
    return ParsedNote(
        markdown=md,
        images=parser.images,
        effective_chars=effective_text_length(md),
    )


def rewrite_note_image_links(markdown: str, key_to_url: dict[str, str]) -> str:
    """将 zotero-image://<key>/<filename> 引用改写为目标相对路径。"""
    if not markdown or not key_to_url:
        return markdown

    def _replace(match: re.Match[str]) -> str:
        alt = match.group(1)
        key = match.group(2)
        new_url = key_to_url.get(key)
        if not new_url:
            return match.group(0)
        return f"![{alt}]({new_url})"

    return re.sub(r"!\[([^\]]*)\]\(zotero-image://([^/]+)/[^)]+\)", _replace, markdown)
