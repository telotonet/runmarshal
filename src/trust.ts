import tls from 'node:tls'

/** A company signs its own servers and puts its authority into the keychain of the Mac, where Node does not look by itself. */
export function trustSystem(system: () => string[] = () => tls.getCACertificates('system')): void {
  try {
    const known = tls.getCACertificates('default'), more = system().filter(certificate => !known.includes(certificate))
    if (more.length) tls.setDefaultCACertificates([...known, ...more])
  } catch (error) {
    console.error(`no certificates of the system: ${(error as Error).message}`) // Node before 24.5
  }
}
