type Child = Node | string | number | false | null | undefined;
type Attrs = Record<string, string | number | boolean | null | undefined | ((event: Event) => void)>;

/**
 * Crée un élément. Les enfants texte passent par des nœuds texte, jamais par innerHTML :
 * le contenu d'un WOD collé ne peut donc pas injecter de HTML.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: (Child | Child[])[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (typeof value === 'function') el.addEventListener(key.replace(/^on/, ''), value);
    // Par l'objet style, pas par l'attribut : la CSP de l'appli refuse les attributs style.
    else if (key === 'style' && typeof value === 'string') el.style.cssText = value;
    else if (value === true) el.setAttribute(key, '');
    else if (value !== false && value != null) el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child !== false && child != null) el.append(typeof child === 'number' ? String(child) : child);
  }
  return el;
}

/*
 * Écrans rafraîchis en continu (chronos) : on ne touche à un élément que si sa valeur change.
 * Sur iPhone, un bouton dont le texte est réécrit pendant l'appui peut ne pas recevoir le clic.
 */
export function updateText(el: HTMLElement, text: string): void {
  if (el.textContent !== text) el.textContent = text;
}

export function updateHidden(el: HTMLElement, hidden: boolean): void {
  if (el.hidden !== hidden) el.hidden = hidden;
}

export function updateDisabled(el: HTMLButtonElement, disabled: boolean): void {
  if (el.disabled !== disabled) el.disabled = disabled;
}

export function updateData(el: HTMLElement, key: string, value: string): void {
  if (el.dataset[key] !== value) el.dataset[key] = value;
}

let toastTimer = 0;

/** Notification brève. Avec `action` (« Annuler »), elle reste plus longtemps et propose un bouton. */
export function toast(message: string, action?: { label: string; run: () => void }): void {
  let el = document.querySelector<HTMLElement>('.toast');
  if (!el) {
    el = h('div', { class: 'toast', role: 'status' });
    document.body.append(el);
  }
  const target = el;
  target.replaceChildren(
    message,
    ...(action
      ? [
          h(
            'button',
            {
              class: 'toast-action',
              onclick: () => {
                dismissToast();
                action.run();
              },
            },
            action.label,
          ),
        ]
      : []),
  );
  target.classList.toggle('has-action', action !== undefined);
  target.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => target.classList.remove('show'), action ? 6000 : 2800);
}

export function dismissToast(): void {
  clearTimeout(toastTimer);
  document.querySelector('.toast')?.classList.remove('show');
}

export interface Choice<T> {
  label: string;
  value: T;
  kind?: 'primary' | 'danger';
  /**
   * Lancée sur le toucher même, avant la fermeture. Safari n'ouvre le sélecteur de fichiers et ne
   * lit le presse-papiers que dans un toucher : après la promesse, il serait trop tard.
   */
  run?: () => void;
}

/** Boîte de dialogue modale. Renvoie null si elle est fermée sans choix (Échap, clic à côté). */
export function choose<T>(title: string, message: string, choices: Choice<T>[]): Promise<T | null> {
  return new Promise((resolve) => {
    const dialog = h('dialog', { class: 'dialog' });
    const close = (value: T | null) => {
      dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.append(
      h('h2', null, title),
      h('p', null, message),
      h(
        'div',
        { class: 'dialog-actions' },
        choices.map((choice) =>
          h(
            'button',
            {
              class: `btn block ${choice.kind ?? ''}`,
              onclick: () => {
                choice.run?.();
                close(choice.value);
              },
            },
            choice.label,
          ),
        ),
      ),
    );
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      close(null);
    });
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) close(null);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Presse-papiers refusé ou indisponible : repli sur la sélection d'un champ caché.
    const area = h('textarea', { class: 'offscreen', readonly: true });
    area.value = text;
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

function download(file: File): void {
  const url = URL.createObjectURL(file);
  const link = h('a', { href: url, download: file.name, class: 'offscreen' });
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Propose un fichier à l'utilisateur. Sur téléphone, la feuille de partage (« Enregistrer l'image »,
 * « Enregistrer dans Fichiers ») est plus fiable qu'un téléchargement, surtout pour une PWA installée
 * sur iOS ; ailleurs, le fichier est téléchargé. Renvoie false si l'utilisateur a annulé.
 */
/** Ouverte depuis l'écran d'accueil (appli installée) plutôt que dans un onglet du navigateur. */
export const isInstalledApp = () =>
  window.matchMedia('(display-mode: standalone)').matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export async function offerFile(file: File): Promise<boolean> {
  const touch = window.matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: file.name });
      return true;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return false;
    }
  }
  download(file);
  return true;
}
