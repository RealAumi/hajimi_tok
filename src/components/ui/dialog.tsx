/**
 * Input: radix-ui Dialog 原语、lucide-react 图标与 @/lib/utils。
 * Output: 导出 Dialog、DialogContent（移动端底部安全抽屉 + 桌面端居中弹窗 + 圆形线性关闭按钮）、DialogHeader、DialogTitle、DialogDescription 组件。
 * Pos: src/components/ui/dialog.tsx，会话单步推理详情模态弹窗基础 UI 组件。
 * 我被更新时，必须同步更新本头注释 + 所属目录 README/INDEX。
 */
import * as React from "react"
import { cn } from "@/lib/utils"
import { XIcon } from "lucide-react"
import { Dialog as DialogPrimitive } from "radix-ui"

function Dialog(props: React.ComponentProps<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root data-slot="dialog" {...props} />
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> & { showCloseButton?: boolean }) {
  return (
    <DialogPrimitive.Portal data-slot="dialog-portal">
      <DialogPrimitive.Overlay
        data-slot="dialog-overlay"
        className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0"
      />
      <DialogPrimitive.Content
        data-slot="dialog-content"
        className={cn(
          "fixed right-0 bottom-0 left-0 z-50 grid max-h-[80svh] w-full gap-4 rounded-t-2xl rounded-b-none border-t border-[var(--theme-border)] bg-[var(--theme-surface-solid)] p-4 pb-[calc(env(safe-area-inset-bottom)+1rem)] text-[var(--theme-text)] shadow-2xl duration-200 outline-none data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:fade-in-0 sm:top-[50%] sm:right-auto sm:bottom-auto sm:left-[50%] sm:max-h-[88dvh] sm:w-full sm:max-w-lg sm:translate-x-[-50%] sm:translate-y-[-50%] sm:rounded-[var(--theme-radius-card)] sm:border sm:p-6 sm:pb-6 sm:data-[state=closed]:zoom-out-95 sm:data-[state=open]:zoom-in-95",
          className
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.Close
            data-slot="dialog-close"
            aria-label="关闭"
            className="absolute top-3 right-3 z-10 inline-flex size-8 cursor-pointer items-center justify-center rounded-full border border-[var(--theme-border)] bg-[var(--theme-surface-elevated)] text-[var(--theme-text-secondary)] transition-colors hover:border-[var(--theme-border-strong)] hover:text-[var(--theme-text)] active:scale-95 focus:outline-hidden disabled:pointer-events-none sm:top-3.5 sm:right-3.5 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon strokeWidth={2} />
            <span className="sr-only">关闭</span>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  )
}

function DialogTitle({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) {
  return (
    <DialogPrimitive.Title
      data-slot="dialog-title"
      className={cn("text-lg leading-none font-semibold text-[var(--theme-text)]", className)}
      {...props}
    />
  )
}

function DialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Description>) {
  return (
    <DialogPrimitive.Description
      data-slot="dialog-description"
      className={cn("text-sm text-[var(--theme-text-muted)]", className)}
      {...props}
    />
  )
}

export { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle }
