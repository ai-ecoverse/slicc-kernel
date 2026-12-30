const given = new Map();
const wanted = new Map();

self.onconnect = ({ ports: [tab] }) => {
  tab.onmessage = ({ data: { name }, ports: [port] }) => {
    const [mine, theirs] = port ? [given, wanted] : [wanted, given];
    const other = theirs.get(name);
    if (!other) return void mine.set(name, port ?? tab);
    theirs.delete(name);
    const [to, sent] = port ? [other, port] : [tab, other];
    to.postMessage({ name }, [sent]);
  };
};
