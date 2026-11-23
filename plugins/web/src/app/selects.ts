/**
 * Lets the stylesheet draw every `<select>` list, where the browser supports a customizable
 * select. Each select gets a `<button>` holding a `<selectedcontent>` copy of its chosen
 * option: the select itself never clips its text, the button can, so a long label ends in an
 * ellipsis instead of running under the arrow. Other browsers keep their own list.
 */
export function installSelects() {
  if (!CSS.supports('appearance', 'base-select')) return;
  const fit = (select: HTMLSelectElement) => {
    if (!(select.firstElementChild instanceof HTMLButtonElement)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.append(document.createElement('selectedcontent'));
      select.prepend(button);
    }
    // The copy is only taken when the choice is set, not when an option's text changes.
    const chosen = select.selectedIndex;
    select.selectedIndex = chosen;
  };
  document.documentElement.classList.add('custom-select');
  for (const select of document.querySelectorAll('select')) fit(select);
  new MutationObserver((records) => {
    const touched = new Set<HTMLSelectElement>();
    for (const record of records) {
      const target = record.target instanceof Element ? record.target : record.target.parentElement;
      const select = target?.closest('select');
      if (select) {
        if (!target!.closest('select > button')) touched.add(select);
        continue;
      }
      for (const node of record.addedNodes) {
        if (node instanceof HTMLSelectElement) touched.add(node);
        else if (node instanceof Element)
          for (const inner of node.querySelectorAll('select')) touched.add(inner);
      }
    }
    for (const select of touched) fit(select);
  }).observe(document.body, { childList: true, subtree: true, characterData: true });
}
