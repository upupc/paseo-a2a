/// <reference lib="dom" />

import { maxPemSize } from "../shared/contracts";

export function pickPemFile() {
  return new Promise<File | undefined>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".pem,application/x-pem-file";
    input.hidden = true;
    const finish = () => {
      const file = input.files?.[0];
      input.remove();
      resolve(file);
    };
    input.addEventListener("change", finish, { once: true });
    input.addEventListener("cancel", finish, { once: true });
    document.body.append(input);
    input.click();
  }).then(async (file) => {
    if (!file) return undefined;
    if (file.size > maxPemSize) throw new Error("The TLS PEM exceeds 128 KiB.");
    return file.text();
  });
}

export function saveCertificateFile(pem: string) {
  const url = URL.createObjectURL(new Blob([pem], { type: "application/x-pem-file" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "paseo-a2a-certificate.pem";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
