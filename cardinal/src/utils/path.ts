export type SplitPathResult = {
  name: string;
  directory: string;
};

export const splitPath = (path: string | undefined): SplitPathResult => {
  if (!path) {
    return { name: '', directory: '' };
  }

  if (path.length === 1 && path.charCodeAt(0) === 47) {
    return { name: '/', directory: '/' };
  }

  let slashIndex = path.length - 1;
  while (slashIndex >= 0 && path.charCodeAt(slashIndex) !== 47) {
    slashIndex -= 1;
  }
  if (slashIndex === -1) {
    return { name: path, directory: '' };
  }

  return {
    name: path.slice(slashIndex + 1),
    directory: slashIndex === 0 ? '/' : path.slice(0, slashIndex),
  };
};
