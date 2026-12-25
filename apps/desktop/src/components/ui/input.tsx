import { cva, type VariantProps } from "class-variance-authority";
import { forwardRef, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { cn } from "../../lib/cn.ts";

// Inset field surface (--control-bg + --shadow-field), heights 28 (sm) / 30 (md).
const inputVariants = cva(
  "ui-input inline-flex min-w-0 text-[var(--fg)] placeholder:text-[var(--fg-subtle)] disabled:pointer-events-none disabled:opacity-45",
  {
    variants: {
      size: {
        sm: "h-7 rounded-[6.5px] px-2 text-[12px]",
        md: "h-[30px] rounded-[7.5px] px-2.5 text-[12.5px]",
      },
      mono: {
        true: "font-mono text-[12px] tracking-normal",
        false: "",
      },
      tabular: {
        true: "tabular-nums",
        false: "",
      },
    },
    defaultVariants: {
      size: "md",
      mono: false,
      tabular: false,
    },
  },
);

export interface InputProps
  extends Omit<InputHTMLAttributes<HTMLInputElement>, "size">,
    VariantProps<typeof inputVariants> {}

export const Input = forwardRef<HTMLInputElement, InputProps>(
  ({ className, size, mono, tabular, type = "text", ...props }, ref) => {
    return (
      <input
        ref={ref}
        type={type}
        className={cn(inputVariants({ size, mono, tabular }), className)}
        {...props}
      />
    );
  },
);
Input.displayName = "Input";

/** Multi-line field with the same inset surface as `Input`. */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, rows = 3, ...props }, ref) => (
    <textarea
      ref={ref}
      rows={rows}
      className={cn(
        inputVariants({ size: "md", mono: true }),
        "block h-auto w-full resize-y py-1.5 leading-5",
        className,
      )}
      {...props}
    />
  ),
);
Textarea.displayName = "Textarea";
