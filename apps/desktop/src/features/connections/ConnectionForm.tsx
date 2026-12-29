import { useLayoutEffect, useRef, type FormEvent, type ReactNode, type RefObject } from "react";
import { X, type LucideIcon } from "lucide-react";
import { useLocaleText } from "../../lib/localization";

type Props = {
  className: string;
  titleId: string;
  title: string;
  icon: LucideIcon;
  initialFocus: string;
  dialogRef?: RefObject<HTMLDialogElement | null>;
  saving: boolean;
  onClose: () => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  noValidate?: boolean;
  sideAction?: ReactNode;
  submitDisabled: boolean;
  submitLabel: string;
  children: ReactNode;
};

/** 新建和编辑表单共享原生模态与焦点生命周期 */
export function ConnectionForm({
  className, titleId, title, icon: Icon, initialFocus, dialogRef, saving, onClose, onSubmit,
  noValidate, sideAction, submitDisabled, submitLabel, children,
}: Props) {
  const t = useLocaleText();
  const localRef = useRef<HTMLDialogElement>(null);
  const ref = dialogRef ?? localRef;

  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.querySelector<HTMLElement>(initialFocus)?.focus();

    // 卸载前先关闭，浏览器才能将焦点交还给工具栏或上一层导入列表
    return () => dialog.close();
  }, [ref, initialFocus]);

  return <dialog ref={ref} className={`connection-dialog connection-form ${className}`} aria-labelledby={titleId}
    onCancel={(event) => {
      event.preventDefault();
      if (!saving) onClose();
    }}>
    <form noValidate={noValidate} onSubmit={onSubmit}>
      <div className="dialog-heading">
        <h2 id={titleId}><Icon size={18} aria-hidden="true" />{title}</h2>
        <button type="button" className="icon-button" aria-label={t("关闭")} disabled={saving} onClick={onClose}>
          <X size={17} aria-hidden="true" />
        </button>
      </div>
      <fieldset className="connection-form-body" disabled={saving}>{children}</fieldset>
      <div className={`dialog-actions ${className}-actions`}>
        {sideAction}
        <span className="statusbar-spacer" />
        <button type="button" className="secondary-button" disabled={saving} onClick={onClose}>{t("取消")}</button>
        <button type="submit" className="primary-button" disabled={saving || submitDisabled}>{submitLabel}</button>
      </div>
    </form>
  </dialog>;
}
