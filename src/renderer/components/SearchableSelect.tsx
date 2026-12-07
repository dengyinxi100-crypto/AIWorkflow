import { useEffect, useMemo, useRef, useState } from "react";

export interface SelectOption {
  value: string;
  label: string;
  hint?: string;
  group?: string;
  badge?: string;
  /** 选中时回传给 onSelect 的附加数据 */
  payload?: unknown;
}

interface SearchableSelectProps {
  value: string;
  options: SelectOption[];
  onChange(value: string): void;
  onSelect?(option: SelectOption): void;
  /** true：可直接输入自定义值；false：只能在列表中选择（输入仅用于过滤） */
  freeText?: boolean;
  /** 非自由输入时，输入框显示的文本 */
  renderValue?(value: string): string;
  placeholder?: string;
  emptyText?: string;
  ariaLabel?: string;
  disabled?: boolean;
  required?: boolean;
  maxVisible?: number;
  /** 输入框下方的一行说明 */
  hint?: string;
}

/**
 * 可搜索下拉：支持上下键、回车、Esc 与鼠标选择。
 * freeText 模式下同时允许直接输入不在列表中的值。
 */
export function SearchableSelect({
  value,
  options,
  onChange,
  onSelect,
  freeText = true,
  renderValue,
  placeholder,
  emptyText = "没有匹配项",
  ariaLabel,
  disabled,
  required,
  maxVisible = 12,
  hint,
}: SearchableSelectProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [text, setText] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const wrapperRef = useRef<HTMLDivElement>(null);

  const displayValue = freeText ? value : text;

  useEffect(() => {
    if (open) return;
    setText(renderValue ? renderValue(value) : value);
  }, [value, open, renderValue]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (!wrapperRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [open]);

  const filtered = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return options;
    return options.filter((option) =>
      [option.value, option.label, option.hint ?? "", option.group ?? "", option.badge ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(keyword),
    );
  }, [options, filter]);

  const visible = filtered.slice(0, maxVisible);

  const groups = useMemo(() => {
    const map = new Map<string, { option: SelectOption; index: number }[]>();
    visible.forEach((option, index) => {
      const key = option.group ?? "";
      const bucket = map.get(key);
      if (bucket) bucket.push({ option, index });
      else map.set(key, [{ option, index }]);
    });
    return [...map.entries()];
  }, [visible]);

  const openList = () => {
    setFilter("");
    setActiveIndex(0);
    if (!freeText) setText("");
    setOpen(true);
  };

  const choose = (option: SelectOption) => {
    onChange(option.value);
    onSelect?.(option);
    setText(option.label);
    setOpen(false);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        openList();
        return;
      }
      setActiveIndex((current) => Math.min(current + 1, Math.max(visible.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(current - 1, 0));
      return;
    }
    if (event.key === "Enter" && open) {
      const option = visible[activeIndex];
      if (option) {
        event.preventDefault();
        choose(option);
      }
      return;
    }
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
    }
  };

  return (
    <div className="combo" ref={wrapperRef}>
      <input
        value={displayValue}
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          setFilter(next);
          setActiveIndex(0);
          setOpen(true);
          if (freeText) onChange(next);
        }}
        onFocus={openList}
        onClick={() => {
          if (!open) openList();
        }}
        onKeyDown={handleKeyDown}
        placeholder={placeholder}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        disabled={disabled}
        required={required}
      />
      {open && (
        <div className="combo-list" role="listbox">
          {visible.length === 0 ? (
            <div className="combo-empty">{emptyText}</div>
          ) : (
            groups.map(([group, items]) => (
              <div className="combo-group" key={group || "default"}>
                {group && <div className="combo-group-label">{group}</div>}
                {items.map(({ option, index }) => (
                  <button
                    type="button"
                    key={`${group}:${option.value}`}
                    className={`combo-option ${index === activeIndex ? "is-active" : ""} ${option.value === value ? "is-current" : ""}`}
                    onMouseEnter={() => setActiveIndex(index)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(option)}
                    role="option"
                    aria-selected={option.value === value}
                  >
                    <span className="combo-option-main">
                      <strong>{option.label}</strong>
                      {option.hint && <small>{option.hint}</small>}
                    </span>
                    {option.badge && <span className="combo-badge">{option.badge}</span>}
                  </button>
                ))}
              </div>
            ))
          )}
          {filtered.length > visible.length && (
            <div className="combo-more">还有 {filtered.length - visible.length} 项，继续输入以缩小范围</div>
          )}
        </div>
      )}
      {hint && <small className="combo-hint">{hint}</small>}
    </div>
  );
}
