export async function dropped(page, paths) {
  await page.evaluate(() => {
    window.drops = new Promise((resolve, reject) => {
      addEventListener('dragover', (event) => event.preventDefault());
      addEventListener('drop', (event) => {
        event.preventDefault();
        const items = [...event.dataTransfer.items];
        Promise.all(items.map((item) => item.getAsFileSystemHandle())).then((handles) => {
          window.handles = handles;
          resolve(handles.map(({ kind }) => kind));
        }, reject);
      });
    });
    window.drops.catch(() => {});
  });
  const data = { items: [], files: paths, dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop'])
    await page.send('Input.dispatchDragEvent', { type, x: 50, y: 50, data });
  return page.evaluate(() => window.drops);
}
