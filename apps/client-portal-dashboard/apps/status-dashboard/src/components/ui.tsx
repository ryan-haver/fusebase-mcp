import { forwardRef, useEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import * as Dialog from '@radix-ui/react-dialog'
import { ArrowRight, Check, ChevronDown, Copy, Search, X } from 'lucide-react'
import { Link } from 'react-router-dom'
import { cn } from '@/lib/utils'

const styles = cva('btn cursor-pointer disabled:cursor-not-allowed', {
  variants: { variant: { solid: 'btn-solid', ghost: 'btn-ghost', outline: 'btn-outline', icon: 'btn-icon', plain: 'btn-plain' } },
  defaultVariants: { variant: 'outline' },
})
export const Button = forwardRef<HTMLButtonElement, ComponentProps<'button'> & VariantProps<typeof styles>>(
  ({ className, variant, type = 'button', ...props }, ref) =>
    <button ref={ref} className={cn(styles({ variant }), className)} type={type} {...props} />,
)
Button.displayName = 'Button'

export const Input = forwardRef<HTMLInputElement, ComponentProps<'input'>>(({ className, ...props }, ref) =>
  <input ref={ref} className={cn('field', className)} {...props} />,
)
Input.displayName = 'Input'

export function Select({ label, options, value, onChange }: {
  label: string; options: Record<string, string>; value: string; onChange: (value: string) => void
}) {
  return <label className="select-field">
    <span className="sr-only">{label}</span>
    <select className="field cursor-pointer" value={value} onChange={event => onChange(event.target.value)}>
      {Object.entries(options).map(([key, text]) => <option value={key} key={key}>{text}</option>)}
    </select>
    <ChevronDown size={15} aria-hidden />
  </label>
}

export function Badge({ tone = '', children, ...props }: ComponentProps<'span'> & { tone?: string }) {
  return <span className={cn('badge', tone)} {...props}>{children}</span>
}

export function Card({ children, className, ...props }: ComponentProps<'section'>) {
  return <section className={cn('card', className)} {...props}>{children}</section>
}

export function Modal({ open, close, title, description, children, className }: {
  open: boolean; close: () => void; title: string; description: string; children: ReactNode; className?: string
}) {
  const opener = useRef<HTMLElement | null>(null)
  return <Dialog.Root open={open} onOpenChange={next => { if (!next) close() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="overlay" />
      <Dialog.Content className={cn('modal', className)}
        onOpenAutoFocus={event => {
          opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          const field = event.currentTarget instanceof HTMLElement && event.currentTarget.querySelector('input')
          if (field) { event.preventDefault(); field.focus() }
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (event.target instanceof HTMLElement) {
            const previous = opener.current
            if (previous?.isConnected) previous.focus({ preventScroll: true })
          }
        }}>
        <div className="modal-heading">
          <Dialog.Title>{title}</Dialog.Title>
          <Dialog.Close asChild><Button variant="icon" aria-label="Close"><X /></Button></Dialog.Close>
        </div>
        <Dialog.Description className="subtle">{description}</Dialog.Description>
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}

export function CopyButton({ text, label = 'Copy', compact = false }: { text: string; label?: string; compact?: boolean }) {
  const [result, setResult] = useState('')
  const timeout = useRef<number>()
  useEffect(() => () => window.clearTimeout(timeout.current), [])
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setResult('Copied')
    } catch { setResult('Copy unavailable') }
    window.clearTimeout(timeout.current)
    timeout.current = window.setTimeout(() => setResult(''), 2400)
  }
  return <Button variant={compact ? 'ghost' : 'outline'} onClick={copy} title={label} aria-label={label}>
    {result === 'Copied' ? <Check /> : <Copy />}
    <span aria-live="polite" className={compact && !result ? 'sr-only' : ''}>{result || label}</span>
  </Button>
}

export function More({ to, children }: { to: string; children: ReactNode }) {
  return <Link className="more" to={to}>{children} <ArrowRight size={15} aria-hidden /></Link>
}

export function External({ children, ...props }: ComponentProps<'a'>) {
  return <a target="_blank" rel="noopener noreferrer" {...props}>{children}</a>
}

export function SearchBox({ value, change, placeholder }: { value: string; change: (value: string) => void; placeholder: string }) {
  return <div className="search-box"><Search size={17} aria-hidden />
    <Input type="search" aria-label={placeholder} placeholder={placeholder} value={value} onChange={e => change(e.target.value)} />
  </div>
}

export function Heading({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <div className="page-title"><div><h1>{title}</h1><p className="subtle">{children}</p></div>{action}</div>
}

export function download(name: string, data: unknown) {
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' }))
  link.download = name + '.json'
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000)
}
