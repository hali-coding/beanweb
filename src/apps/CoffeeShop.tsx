import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { CoffeeShopIcon } from '@/lib/icons'
import { coffeeShopSource } from '@/lib/packages/coffeeshop'
import { PackageError, type InstalledPackage } from '@/lib/packages/types'
import { listSources, type PackageListing, type PackageSource } from '@/lib/packages/source'
import { NEEDS_PRO, installPackage, permissionLines, uninstallPackage } from '@/lib/packages/install'
import { packageRoot } from '@/lib/packages/bridge'
import { compareVersions, isProOnly } from '@/lib/packages/manifest'
import { getOrgApps, type OrgAppService } from '@/lib/packages/orgApps'
import { isPro } from '@/lib/edition'
import { getPolicy } from '@/lib/policy'
import { Box, Button, StatusBar, TextControl } from '@/widgets/controls'
import { MenuBar, type MenuDef } from '@/widgets/Menu'
import { useDesktop } from '@/store/desktop'
import { usePackages } from '@/store/packages'
import { packageIcon } from './packageApp'
import { launchApp, registerApp, type AppProps } from './registry'
import './coffeeshop.css'

/**
 * Coffee Shop: the app store, and the only place a package is installed,
 * removed or browsed from.
 *
 * One window, two panes, the shape SoftwareValet used for the same two
 * questions -- *what is available* and *what is on the disk* -- rather than
 * one screen trying to be both. This used to be that split across two apps
 * (Coffee Shop and the standalone Installer); merging them cost nothing
 * structural, because installing was already one function
 * (`installPackage`, bytes in) that neither app owned -- only the window
 * around it changed.
 *
 * `view` picks which pane is showing; the detail pane and the action row
 * below the list read whichever one is active, so there is one of each
 * rather than two.
 *
 * The two panes are drawn differently on purpose. Browse is a shelf -- a
 * grid of cards, each one the package's *own* icon at 48px -- because
 * artwork is what you have to go on before a package is yours. Installed is
 * an inventory of rows, icon then name then figures, because by then you
 * know what the thing is and are looking for one of them. A column of
 * 16px glyphs beside a table served neither.
 */

type View = 'browse' | 'installed'

const formatSize = (bytes?: number): string =>
  bytes === undefined
    ? '—'
    : bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${Math.ceil(bytes / 1024)} KB`

const formatDate = (ms: number): string =>
  ms ? new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—'

/** How often the service list is re-read while a deploy is under way. */
export const SERVICE_POLL_MS = 2000

/** A service is in use -- something is answering -- once it has a version and was not stopped. */
const serviceUp = (s: OrgAppService | undefined): s is OrgAppService & { version: string } =>
  !!s && s.version !== null && s.status !== 'stopped'

/** A deploy or an update has been asked for and has not landed yet. */
const servicePending = (s: OrgAppService | undefined): boolean =>
  !!s && (s.status === 'pending' || (!!s.desiredVersion && s.desiredVersion !== s.version && s.status !== 'failed'))

function serviceText(s: OrgAppService | undefined): string {
  if (!s || (s.version === null && s.status === 'stopped')) return 'Not deployed'
  if (s.status === 'stopped') return `Stopped (version ${s.version})`
  if (servicePending(s)) {
    return s.version ? `Running ${s.version}, updating to ${s.desiredVersion}…` : 'Being deployed…'
  }
  if (s.status === 'failed') {
    return s.version ? `Running ${s.version}; the last change failed` : 'Failed to start'
  }
  return `Running version ${s.version}`
}

/**
 * Why this listing cannot be installed or updated here, or null if it can.
 *
 * A Pro-only package cannot run on the desktop edition. A Pro app's frontend
 * is per user but its service is the organisation's, and a user must never
 * run a frontend ahead of the service it talks to -- so the frontend waits
 * until the service is at least the catalogue's version.
 */
function installBlock(
  listing: PackageListing,
  service: OrgAppService | undefined,
  admin = false,
): string | null {
  if (isProOnly(listing) && !isPro) return NEEDS_PRO
  if (!isPro || !listing.hasBackend) return null
  // The same rule for an admin, who is told the way through rather than to
  // ask someone who turns out to be themselves.
  if (!serviceUp(service)) {
    if (servicePending(service)) return 'Its service is being deployed; try again in a moment.'
    return admin
      ? 'Deploy its service for your organisation first (Deploy Service…).'
      : 'Ask your administrator to deploy this app for your organisation.'
  }
  if (compareVersions(service.version, listing.version) < 0) {
    return admin
      ? `Update its service to version ${listing.version} first (Update Service…).`
      : `Waiting for your administrator to update its service to version ${listing.version}.`
  }
  return null
}

export function CoffeeShop({ windowId }: AppProps) {
  const installed = usePackages((s) => s.installed)
  const requestClose = useDesktop((s) => s.requestClose)
  const showAlert = useDesktop((s) => s.showAlert)

  const [view, setView] = useState<View>('browse')
  const [listings, setListings] = useState<PackageListing[]>([])
  const [query, setQuery] = useState('')
  const [selectedBrowseId, setSelectedBrowseId] = useState<string | null>(null)
  const [selectedInstalledId, setSelectedInstalledId] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  /**
   * The whole catalogue, unfiltered, for working out pending updates.
   * `listings` is what Browse shows and follows the search; this does not,
   * or searching for one package would make every other update vanish.
   */
  const [catalogue, setCatalogue] = useState<PackageListing[]>([])
  /** The organisation's app services (Pro only); null until read, or with no Pro server. */
  const [services, setServices] = useState<Map<string, OrgAppService> | null>(null)

  const orgApps = getOrgApps()
  const admin = isPro && getPolicy().user?.admin === true

  const installedById = useMemo(() => new Map(installed.map((p) => [p.manifest.id, p])), [installed])
  const catalogueById = useMemo(() => new Map(catalogue.map((l) => [l.id, l])), [catalogue])

  const refreshServices = useCallback(async () => {
    if (!orgApps) return
    try {
      setServices(await orgApps.list())
    } catch {
      // A server that cannot say is treated as "nothing deployed": the
      // buttons that depend on it stay off, which is the safe direction.
      setServices(new Map())
    }
  }, [orgApps])

  const refresh = useCallback(
    async (q: string) => {
      setLoading(true)
      setError(null)
      void refreshServices()
      try {
        const found = await coffeeShopSource.list(q || undefined)
        setListings(found)
        if (!q) setCatalogue(found)
      } catch (err) {
        setListings([])
        setError(err instanceof PackageError ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [refreshServices],
  )

  useEffect(() => {
    void refresh('')
    // Only on mount: a search is a deliberate submit, not a live filter, so
    // typing does not refetch on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const browseRows = useMemo(
    () => [...listings].sort((a, b) => a.name.localeCompare(b.name)),
    [listings],
  )
  const installedRows = useMemo(() => {
    const q = query.trim().toLowerCase()
    const filtered = q ? installed.filter((p) => p.manifest.name.toLowerCase().includes(q)) : installed
    return [...filtered].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name))
  }, [installed, query])

  /* While a deploy is under way, re-read the services until it lands. */
  const anyPending = useMemo(() => [...(services?.values() ?? [])].some(servicePending), [services])
  const poll = useRef<number | null>(null)
  useEffect(() => {
    if (!anyPending) return
    poll.current = window.setInterval(() => void refreshServices(), SERVICE_POLL_MS)
    return () => {
      if (poll.current !== null) window.clearInterval(poll.current)
      poll.current = null
    }
  }, [anyPending, refreshServices])

  /**
   * For each installed package, the newer catalogue listing if there is one,
   * and whether it may be taken yet. Keyed by id.
   */
  const updates = useMemo(() => {
    const out = new Map<string, { listing: PackageListing; block: string | null }>()
    for (const pkg of installed) {
      const listing = catalogueById.get(pkg.manifest.id)
      if (!listing || compareVersions(listing.version, pkg.manifest.version) <= 0) continue
      out.set(pkg.manifest.id, { listing, block: installBlock(listing, services?.get(listing.id), admin) })
    }
    return out
  }, [installed, catalogueById, services, admin])
  const readyUpdates = useMemo(() => [...updates.values()].filter((u) => !u.block), [updates])

  const currentListing = browseRows.find((l) => l.id === selectedBrowseId)
  const currentListingInstalled = currentListing ? installedById.get(currentListing.id) : undefined
  const currentInstalled: InstalledPackage | undefined = installed.find(
    (p) => p.manifest.id === selectedInstalledId,
  )
  const currentService = currentListing ? services?.get(currentListing.id) : undefined
  const currentBlock = currentListing ? installBlock(currentListing, currentService, admin) : null
  const currentListingNewer =
    !!currentListing &&
    !!currentListingInstalled &&
    compareVersions(currentListing.version, currentListingInstalled.manifest.version) > 0
  const currentUpdate = currentInstalled ? updates.get(currentInstalled.manifest.id) : undefined

  /* What an admin may do to the selected listing's service, if anything. */
  const serviceAction: 'deploy' | 'update' | null =
    !admin || !orgApps || !currentListing?.hasBackend
      ? null
      : !serviceUp(currentService)
        ? servicePending(currentService)
          ? null
          : 'deploy'
        : compareVersions(currentService.version, currentListing.version) < 0 ||
            (currentService.status === 'failed' && !servicePending(currentService))
          ? 'update'
          : null

  const installListing = useCallback(
    async (listing: PackageListing) => {
      const bytes = await coffeeShopSource.fetch(listing.id)
      if (!bytes) return null
      return installPackage(bytes, coffeeShopSource.id)
    },
    [],
  )

  const updateInstalled = useCallback(async () => {
    if (!currentUpdate || currentUpdate.block || busy) return
    setBusy(true)
    try {
      await installListing(currentUpdate.listing)
    } catch (err) {
      const message = err instanceof PackageError ? err.message : String(err)
      await showAlert('stop', 'Coffee Shop', message)
    } finally {
      setBusy(false)
    }
  }, [currentUpdate, busy, installListing, showAlert])

  const updateAll = useCallback(async () => {
    if (busy || !readyUpdates.length) return
    setBusy(true)
    try {
      // One at a time, each with its own confirmation: an update re-asks for
      // the new version's permissions, and agreeing to one is not agreeing to all.
      for (const u of readyUpdates) {
        const result = await installListing(u.listing)
        if (!result?.installed) break
      }
    } catch (err) {
      const message = err instanceof PackageError ? err.message : String(err)
      await showAlert('stop', 'Coffee Shop', message)
    } finally {
      setBusy(false)
    }
  }, [busy, readyUpdates, installListing, showAlert])

  /** Run one of the admin's service actions, confirming first. */
  const serviceCommand = useCallback(
    async (kind: 'deploy' | 'update' | 'rollback' | 'stop') => {
      if (!orgApps || !currentListing || busy) return
      const name = currentListing.name
      const svc = currentService
      const text = {
        deploy:
          `Deploy ${name} ${currentListing.version} for everyone in your organisation?\n\n` +
          'Its service will run on your BeanWeb server. If it keeps data, it gets a database schema ' +
          'of its own; stopping it later never deletes that data.',
        update:
          `Update the ${name} service from ${svc?.version ?? 'its last version'} to ${currentListing.version}?\n\n` +
          'Its data is backed up first. If the update fails, the running version keeps serving.',
        rollback:
          `Roll the ${name} service back from ${svc?.version} to ${svc?.previousVersion}?\n\n` +
          'Its data is left as it is. People who already updated may see errors until they reinstall the matching version.',
        stop:
          `Stop the ${name} service?\n\nNobody can use ${name} until it is deployed again. Its data is kept.`,
      }[kind]
      const verb = { deploy: 'Deploy', update: 'Update', rollback: 'Roll Back', stop: 'Stop' }[kind]
      const answer = await showAlert(kind === 'stop' || kind === 'rollback' ? 'stop' : 'warn', 'Coffee Shop', text, ['Cancel', verb], 1)
      if (answer !== 1) return
      setBusy(true)
      try {
        if (kind === 'deploy' || kind === 'update') await orgApps.deploy(currentListing.id)
        else if (kind === 'rollback') await orgApps.rollback(currentListing.id)
        else await orgApps.stop(currentListing.id)
        await refreshServices()
      } catch (err) {
        await showAlert('stop', 'Coffee Shop', err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [orgApps, currentListing, currentService, busy, showAlert, refreshServices],
  )

  const installFromCatalogue = useCallback(async () => {
    if (!currentListing || busy || currentBlock) return
    setBusy(true)
    try {
      await installListing(currentListing)
    } catch (err) {
      const message = err instanceof PackageError ? err.message : String(err)
      await showAlert('stop', 'Coffee Shop', message)
    } finally {
      setBusy(false)
    }
  }, [currentListing, busy, currentBlock, installListing, showAlert])

  const installFromSource = useCallback(
    async (source: PackageSource) => {
      if (busy) return
      setBusy(true)
      try {
        const bytes = await source.fetch()
        // Null is a cancelled picker, not a failure: say nothing.
        if (!bytes) return
        const result = await installPackage(bytes, source.id)
        if (result.installed) {
          setView('installed')
          setSelectedInstalledId(result.installed.manifest.id)
        }
      } catch (err) {
        const message = err instanceof PackageError ? err.message : String(err)
        await showAlert('stop', 'Coffee Shop', message)
      } finally {
        setBusy(false)
      }
    },
    [busy, showAlert],
  )

  const remove = useCallback(async () => {
    if (!currentInstalled || busy) return
    setBusy(true)
    try {
      if (await uninstallPackage(currentInstalled.manifest.id)) setSelectedInstalledId(null)
    } finally {
      setBusy(false)
    }
  }, [currentInstalled, busy])

  // Every non-browsable source gets its own "Install from X…" item, the way
  // the standalone Installer offered one per source; a browsable source has
  // no menu item because it is a whole pane, not a picker -- Coffee Shop's
  // own catalogue is the *Browse* tab, and it is the only browsable source
  // there is today.
  const uploadSources = useMemo(() => listSources().filter((s) => !s.browsable), [])

  const menus: MenuDef[] = useMemo(
    () => [
      {
        title: 'File',
        items: [
          ...uploadSources.map((source) => ({
            label: `Install from ${source.name}…`,
            disabled: busy,
            onSelect: () => void installFromSource(source),
          })),
          {
            label: readyUpdates.length ? `Update All (${readyUpdates.length})…` : 'Update All',
            disabled: busy || !readyUpdates.length,
            onSelect: () => void updateAll(),
          },
          { separator: true },
          {
            label: 'Refresh Catalogue',
            shortcut: 'Alt+R',
            disabled: loading || view !== 'browse',
            onSelect: () => void refresh(query),
          },
          { separator: true },
          { label: 'Close', shortcut: 'Alt+W', onSelect: () => void requestClose(windowId) },
        ],
      },
      // The organisation's side of a Pro app, for admins only. Acts on the
      // listing selected in Browse.
      ...(admin && orgApps
        ? [
            {
              title: 'Service',
              items: [
                {
                  label: 'Deploy for Organisation…',
                  disabled: busy || view !== 'browse' || serviceAction !== 'deploy',
                  onSelect: () => void serviceCommand('deploy'),
                },
                {
                  label: 'Update Service…',
                  disabled: busy || view !== 'browse' || serviceAction !== 'update',
                  onSelect: () => void serviceCommand('update'),
                },
                {
                  label: currentService?.previousVersion
                    ? `Roll Back to ${currentService.previousVersion}…`
                    : 'Roll Back…',
                  disabled:
                    busy || view !== 'browse' || !currentService?.previousVersion || servicePending(currentService),
                  onSelect: () => void serviceCommand('rollback'),
                },
                { separator: true },
                {
                  label: 'Stop Service…',
                  disabled: busy || view !== 'browse' || !serviceUp(currentService),
                  onSelect: () => void serviceCommand('stop'),
                },
              ],
            },
          ]
        : []),
      {
        title: 'Help',
        items: [
          // The one thing a store owes a user before they install a stranger's
          // code: what it will be able to do. Its own window rather than an
          // alert, because it is a page with links in it -- see PackageHelp.
          // Launched by id, like every other cross-app launch here: an
          // import would pull one app's module into another's for a string.
          { label: 'About Packages…', onSelect: () => launchApp('packagehelp') },
        ],
      },
    ],
    [
      admin,
      busy,
      currentService,
      installFromSource,
      loading,
      orgApps,
      query,
      readyUpdates.length,
      refresh,
      requestClose,
      serviceAction,
      serviceCommand,
      updateAll,
      uploadSources,
      view,
      windowId,
    ],
  )

  const submitSearch = (e: React.FormEvent) => {
    e.preventDefault()
    if (view === 'browse') void refresh(query)
  }

  const BrowseIcon = packageIcon(currentListing?.iconSvg)
  const InstalledIcon = packageIcon(currentInstalled?.iconSvg)

  return (
    <div className="coffeeshop">
      <MenuBar menus={menus} />

      {/* The window's tab says "Coffee Shop"; this says what a Coffee Shop
          is, which a name on its own cannot. */}
      <header className="coffeeshop-banner">
        <CoffeeShopIcon size={32} className="coffeeshop-banner-icon" />
        <div className="coffeeshop-banner-text">
          <h1>Coffee Shop</h1>
          <p>The BeanWeb app store — browse packages and install them onto this desk.</p>
        </div>
      </header>

      <div className="coffeeshop-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'installed'}
          className="coffeeshop-tab"
          data-active={view === 'installed'}
          onClick={() => setView('installed')}
        >
          Installed
          {readyUpdates.length ? (
            <span className="coffeeshop-tab-count" title="Updates available">
              {readyUpdates.length}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'browse'}
          className="coffeeshop-tab"
          data-active={view === 'browse'}
          onClick={() => setView('browse')}
        >
          Browse
        </button>
      </div>

      <form className="coffeeshop-search" onSubmit={submitSearch}>
        <TextControl
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search…"
          aria-label="Search"
        />
        {view === 'browse' ? (
          <Button type="submit" disabled={loading}>
            Search
          </Button>
        ) : null}
      </form>

      {view === 'browse' ? (
        <div className="coffeeshop-list b-scroll">
          {error ? (
            <p className="coffeeshop-empty">{error} <em>File → Refresh Catalogue</em> tries again.</p>
          ) : loading && browseRows.length === 0 ? (
            <p className="coffeeshop-empty">Loading…</p>
          ) : browseRows.length === 0 ? (
            <p className="coffeeshop-empty">
              {query ? `Nothing matches "${query}".` : 'Nothing is listed yet.'}
            </p>
          ) : (
            <div className="coffeeshop-grid">
              {browseRows.map((listing) => {
                const CardIcon = packageIcon(listing.iconSvg)
                const onDisk = installedById.get(listing.id)
                const newer = !!onDisk && compareVersions(listing.version, onDisk.manifest.version) > 0
                return (
                  <button
                    key={listing.id}
                    type="button"
                    className="coffeeshop-card"
                    data-selected={selectedBrowseId === listing.id}
                    aria-pressed={selectedBrowseId === listing.id}
                    onClick={() => setSelectedBrowseId(listing.id)}
                    onDoubleClick={() => {
                      setSelectedBrowseId(listing.id)
                      if (onDisk) launchApp(onDisk.manifest.id)
                    }}
                  >
                    {onDisk ? (
                      <span className="coffeeshop-badge">{newer ? 'Update' : 'Installed'}</span>
                    ) : null}
                    {isProOnly(listing) ? (
                      <span className="coffeeshop-badge coffeeshop-badge--pro">Pro only</span>
                    ) : null}
                    <span className="coffeeshop-card-art">
                      <CardIcon size={48} />
                    </span>
                    <span className="coffeeshop-card-name">{listing.name}</span>
                    <span className="coffeeshop-card-meta">
                      {listing.publisher ?? `Version ${listing.version}`}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="coffeeshop-list b-scroll">
          {installedRows.length === 0 ? (
            <p className="coffeeshop-empty">
              {query ? (
                `Nothing installed matches "${query}".`
              ) : (
                <>
                  Nothing is installed yet. <em>File → Install from This computer…</em> takes a{' '}
                  <code>.pkg</code> file, or try the <em>Browse</em> tab.
                </>
              )}
            </p>
          ) : (
            <div className="coffeeshop-rows">
              {installedRows.map((pkg) => {
                const RowIcon = packageIcon(pkg.iconSvg)
                const update = updates.get(pkg.manifest.id)
                return (
                  <button
                    key={pkg.manifest.id}
                    type="button"
                    className="coffeeshop-row"
                    data-selected={selectedInstalledId === pkg.manifest.id}
                    aria-pressed={selectedInstalledId === pkg.manifest.id}
                    onClick={() => setSelectedInstalledId(pkg.manifest.id)}
                    onDoubleClick={() => launchApp(pkg.manifest.id)}
                  >
                    <span className="coffeeshop-row-art">
                      <RowIcon size={32} />
                    </span>
                    <span className="coffeeshop-row-text">
                      <span className="coffeeshop-row-name">{pkg.manifest.name}</span>
                      <span className="coffeeshop-row-meta">
                        Version {pkg.manifest.version} · {formatSize(pkg.sizeBytes)} · installed{' '}
                        {formatDate(pkg.installedAt)}
                      </span>
                      {update ? (
                        <span className="coffeeshop-row-meta coffeeshop-row-update">
                          {pkg.manifest.version} → {update.listing.version}
                          {update.block ? (admin ? ' · update its service first' : ' · waiting for your administrator') : ''}
                        </span>
                      ) : null}
                    </span>
                    {update && !update.block ? (
                      <span className="coffeeshop-badge coffeeshop-badge--row">Update available</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="coffeeshop-detail">
        {view === 'browse' ? (
          <Box label={currentListing ? currentListing.name : 'Package'}>
            {currentListing ? (
              <div className="coffeeshop-detail-body">
                <span className="coffeeshop-detail-icon">
                  <BrowseIcon size={48} />
                </span>
                <dl className="coffeeshop-specs">
                  <dt>Publisher</dt>
                  <dd>{currentListing.publisher ?? 'Unknown'}</dd>
                  <dt>Identifier</dt>
                  <dd className="b-fixed">{currentListing.id}</dd>
                  <dt>Size</dt>
                  <dd>{formatSize(currentListing.sizeBytes)}</dd>
                  {isProOnly(currentListing) ? (
                    <>
                      <dt>Edition</dt>
                      <dd>BeanWeb Pro only</dd>
                    </>
                  ) : null}
                  {isPro && currentListing.hasBackend ? (
                    <>
                      <dt>Service</dt>
                      <dd className="coffeeshop-service" data-status={currentService?.status ?? 'none'}>
                        {serviceText(currentService)}
                        {currentService?.status === 'failed' && currentService.detail && admin ? (
                          <span className="coffeeshop-service-detail b-fixed">{currentService.detail}</span>
                        ) : null}
                      </dd>
                    </>
                  ) : null}
                  {currentListing.summary ? (
                    <>
                      <dt>About</dt>
                      <dd>{currentListing.summary}</dd>
                    </>
                  ) : null}
                  {currentListing.description ? (
                    <>
                      <dt>Description</dt>
                      <dd className="coffeeshop-description">{currentListing.description}</dd>
                    </>
                  ) : null}
                  {currentListingInstalled ? (
                    <>
                      <dt>Installed</dt>
                      <dd>version {currentListingInstalled.manifest.version}</dd>
                    </>
                  ) : null}
                </dl>
                {currentBlock ? <p className="coffeeshop-why">{currentBlock}</p> : null}
              </div>
            ) : (
              <p className="coffeeshop-hint">Select a package to see what it is.</p>
            )}
          </Box>
        ) : (
          <Box label={currentInstalled ? currentInstalled.manifest.name : 'Package'}>
            {currentInstalled ? (
              <div className="coffeeshop-detail-body">
                <span className="coffeeshop-detail-icon">
                  <InstalledIcon size={48} />
                </span>
                <dl className="coffeeshop-specs">
                  <dt>Publisher</dt>
                  <dd>{currentInstalled.manifest.publisher ?? 'Unknown'}</dd>
                  <dt>Identifier</dt>
                  <dd className="b-fixed">{currentInstalled.manifest.id}</dd>
                  <dt>Documents</dt>
                  <dd className="b-fixed">{packageRoot(currentInstalled.manifest.id)}</dd>
                  {currentUpdate ? (
                    <>
                      <dt>Update</dt>
                      <dd>
                        Version {currentUpdate.listing.version} is available
                        {currentUpdate.block ? (
                          <span className="coffeeshop-why">{currentUpdate.block}</span>
                        ) : null}
                      </dd>
                    </>
                  ) : null}
                  <dt>Access</dt>
                  <dd>
                    {permissionLines(currentInstalled.manifest.permissions).length
                      ? permissionLines(currentInstalled.manifest.permissions).map((line) => (
                          <span key={line} className="coffeeshop-perm">
                            {line}
                          </span>
                        ))
                      : 'None requested'}
                  </dd>
                  {currentInstalled.manifest.summary ? (
                    <>
                      <dt>About</dt>
                      <dd>{currentInstalled.manifest.summary}</dd>
                    </>
                  ) : null}
                  {currentInstalled.manifest.description ? (
                    <>
                      <dt>Description</dt>
                      <dd className="coffeeshop-description">{currentInstalled.manifest.description}</dd>
                    </>
                  ) : null}
                </dl>
              </div>
            ) : (
              <p className="coffeeshop-hint">Select a package to see what it is and what it may do.</p>
            )}
          </Box>
        )}
      </div>

      <div className="coffeeshop-actions">
        {busy ? <StatusBar value={100} /> : <span className="b-spacer" />}
        {view === 'browse' ? (
          <>
            {serviceAction ? (
              <Button disabled={busy} onClick={() => void serviceCommand(serviceAction)}>
                {serviceAction === 'deploy' ? 'Deploy Service…' : 'Update Service…'}
              </Button>
            ) : null}
            {currentListingInstalled ? (
              <Button disabled={busy} onClick={() => launchApp(currentListingInstalled.manifest.id)}>
                Open
              </Button>
            ) : null}
            <Button
              disabled={!currentListing || busy || !!currentBlock}
              onClick={() => void installFromCatalogue()}
              isDefault={!currentListingInstalled || currentListingNewer}
            >
              {currentListingNewer ? 'Update…' : currentListingInstalled ? 'Reinstall…' : 'Install…'}
            </Button>
          </>
        ) : (
          <>
            {currentUpdate ? (
              <Button
                disabled={busy || !!currentUpdate.block}
                isDefault={!currentUpdate.block}
                onClick={() => void updateInstalled()}
              >
                Update…
              </Button>
            ) : null}
            <Button disabled={!currentInstalled || busy} onClick={() => currentInstalled && launchApp(currentInstalled.manifest.id)}>
              Open
            </Button>
            <Button disabled={!currentInstalled || busy} onClick={() => void remove()}>
              Remove…
            </Button>
          </>
        )}
      </div>
    </div>
  )
}

registerApp({
  id: 'coffeeshop',
  name: 'Coffee Shop',
  component: CoffeeShop,
  icon: CoffeeShopIcon,
  defaultW: 560,
  defaultH: 520,
  minW: 380,
  minH: 340,
  singleton: true,
})
