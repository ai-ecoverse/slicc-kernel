const FIRST_MS = 50;
const LAST_MS = 2000;

export type ImportModule = (url: string, source: string | undefined) => Promise<unknown>;

export function lastingImport(
  read: (url: string) => Promise<unknown>,
  load: (url: string) => Promise<unknown> = (url) => import(url)
): ImportModule {
  const there = (url: string) =>
    read(url).then(
      () => true,
      () => false
    );
  const imported = async (url: string, source: string | undefined): Promise<unknown> => {
    try {
      return await load(url);
    } catch (err) {
      if (source === undefined || (await there(url))) throw err;
      for (let wait = FIRST_MS; wait <= LAST_MS; wait *= 2) {
        const again = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        if (await there(again)) return imported(again, source);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
      throw err;
    }
  };
  return imported;
}
