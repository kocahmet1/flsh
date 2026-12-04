import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import {
  clickDownloadLink,
  formatDuration,
  formatFileSize,
  getCachedDeckAudioInfo,
  prepareDeckAudioMp3,
  revokeDownloadObjectUrl,
  triggerMp3Download,
} from '../utils/deckAudioExport';

const PALETTE = {
  overlay: 'rgba(13, 20, 49, 0.68)',
  surface: '#FBFCFF',
  cardBg: '#F4F6FF',
  cardSelectedBg: '#EEF1FF',
  border: '#D6DCFF',
  borderSelected: '#5C6BFF',
  text: '#384188',
  textMuted: '#6E779F',
  pillBg: '#EEF1FF',
  pillText: '#5A67D7',
  accentStart: '#5C6BFF',
  accentEnd: '#8376FF',
  successBg: '#EAFBF2',
  successBorder: '#AEE8C9',
  successText: '#14804A',
  warnBg: '#FFF8E6',
  warnBorder: '#F7D78C',
  warnText: '#946200',
  errorBg: '#FFF0F3',
  errorBorder: '#F8BCC8',
  errorText: '#B92947',
};

export default function DeckAudioDownloadModal({
  visible,
  deck,
  onClose,
  onCacheUpdated,
  onGenerateAudio,
}) {
  const [selectedMode, setSelectedMode] = useState('all');
  const [isWorking, setIsWorking] = useState(false);
  const [progress, setProgress] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);
  const [readyExports, setReadyExports] = useState({});
  const objectUrlsRef = useRef([]);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      objectUrlsRef.current.forEach((url) => revokeDownloadObjectUrl(url));
      objectUrlsRef.current = [];
    };
  }, []);

  const allInfo = useMemo(() => getCachedDeckAudioInfo(deck, 'all'), [deck]);
  const unknownInfo = useMemo(() => getCachedDeckAudioInfo(deck, 'unknown'), [deck]);

  // Reset transient feedback when opening modal or changing deck
  useEffect(() => {
    if (visible) {
      setErrorMessage(null);
      setProgress(null);
      // If user previously had 'unknown' selected and now no unknown cards have audio, default back to 'all'
      if (selectedMode === 'unknown' && unknownInfo.summary.cardsWithAudioCount === 0) {
        setSelectedMode('all');
      }
    }
  }, [visible, deck?.id]);

  // Invalidate in-memory ready export if underlying deck signature changes
  useEffect(() => {
    setReadyExports((prev) => {
      const next = { ...prev };
      let changed = false;
      if (next.all && next.all.signature !== allInfo.signature) {
        delete next.all;
        changed = true;
      }
      if (next.unknown && next.unknown.signature !== unknownInfo.signature) {
        delete next.unknown;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [allInfo.signature, unknownInfo.signature]);

  const selectedInfo = selectedMode === 'unknown' ? unknownInfo : allInfo;
  const currentReady = readyExports[selectedMode] || null;
  const canDownloadSelected = selectedInfo.summary.cardsWithAudioCount > 0;
  const hasAnyDeckAudio = allInfo.summary.cardsWithAudioCount > 0;

  const handleClose = () => {
    if (isWorking) return;
    onClose?.();
  };

  const handleBuildAndDownload = async () => {
    if (!deck || isWorking || !canDownloadSelected) return;

    setIsWorking(true);
    setErrorMessage(null);
    setProgress({
      stage: 'checking_cache',
      percent: 5,
      message: 'Preparing deck audio...',
    });

    try {
      const runExportAndDownload = async (forceRebuild) => {
        const exportResult = await prepareDeckAudioMp3(deck, {
          mode: selectedMode,
          forceRebuild,
          onProgress: (step) => {
            if (mountedRef.current) {
              setProgress(step);
            }
          },
        });

        if (!mountedRef.current) return null;

        setProgress({
          stage: 'downloading',
          percent: 96,
          message: exportResult.fromCache
            ? 'Downloading cached MP3...'
            : 'Starting MP3 download...',
        });

        const downloadResult = await triggerMp3Download({
          blob: exportResult.blob,
          downloadUrl: exportResult.downloadUrl,
          filename: exportResult.filename,
        });

        return { exportResult, downloadResult };
      };

      let outcome;
      try {
        outcome = await runExportAndDownload(false);
      } catch (err) {
        if (err?.code === 'CACHE_STALE') {
          console.warn('[DeckAudioDownloadModal] Cloud cache missing, rebuilding fresh MP3...');
          outcome = await runExportAndDownload(true);
        } else {
          throw err;
        }
      }

      if (!outcome || !mountedRef.current) return;
      const { exportResult, downloadResult } = outcome;

      if (downloadResult?.objectUrl) {
        objectUrlsRef.current.push(downloadResult.objectUrl);
      }

      if (!mountedRef.current) return;

      const resolvedSize =
        exportResult.fileSizeBytes || downloadResult?.blob?.size || null;

      setReadyExports((prev) => ({
        ...prev,
        [selectedMode]: {
          ...exportResult,
          fileSizeBytes: resolvedSize,
          objectUrl: downloadResult?.objectUrl || null,
          blob: downloadResult?.blob || exportResult.blob || null,
        },
      }));

      setProgress({
        stage: 'ready',
        percent: 100,
        message: 'MP3 download started!',
      });

      if (!exportResult.fromCache && exportResult.cachedInCloud) {
        onCacheUpdated?.();
      }
    } catch (error) {
      console.error('[DeckAudioDownloadModal] Export failed:', error);
      if (mountedRef.current) {
        setErrorMessage(
          error?.message || 'Could not create the MP3 file. Please try again.'
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsWorking(false);
      }
    }
  };

  const handleSaveAgainSync = () => {
    if (!currentReady || isWorking) return;

    // Synchronous path for mobile Safari / strict browsers when Blob URL is ready
    if (Platform.OS === 'web' && currentReady.objectUrl) {
      clickDownloadLink(currentReady.objectUrl, currentReady.filename, true);
      return;
    }

    if (Platform.OS === 'web' && currentReady.downloadUrl) {
      clickDownloadLink(currentReady.downloadUrl, currentReady.filename, false);
      return;
    }

    void triggerMp3Download({
      blob: currentReady.blob,
      downloadUrl: currentReady.downloadUrl,
      filename: currentReady.filename,
      existingObjectUrl: currentReady.objectUrl,
    });
  };

  const renderOptionCard = ({ mode, title, icon, info }) => {
    const isSelected = selectedMode === mode;
    const { summary, isCached, cacheEntry } = info;
    const isDisabled = summary.cardsWithAudioCount === 0 || isWorking;

    let subtitle = '';
    if (summary.totalScopeCards === 0) {
      subtitle =
        mode === 'unknown'
          ? 'All cards are already marked known'
          : 'This deck has no cards yet';
    } else if (summary.cardsWithAudioCount === 0) {
      subtitle = `${summary.totalScopeCards} card(s) • No audio generated yet`;
    } else if (summary.cardsWithoutAudioCount > 0) {
      subtitle = `${summary.cardsWithAudioCount} of ${summary.totalScopeCards} cards have audio`;
    } else {
      subtitle = `${summary.cardsWithAudioCount} card${summary.cardsWithAudioCount === 1 ? '' : 's'} ready`;
    }

    const cacheMetaParts = [];
    if (cacheEntry?.durationSeconds) {
      cacheMetaParts.push(formatDuration(cacheEntry.durationSeconds));
    }
    if (cacheEntry?.fileSizeBytes) {
      cacheMetaParts.push(formatFileSize(cacheEntry.fileSizeBytes));
    }

    return (
      <TouchableOpacity
        key={mode}
        accessibilityRole="radio"
        accessibilityState={{ selected: isSelected, disabled: isDisabled }}
        style={[
          styles.optionCard,
          isSelected && styles.optionCardSelected,
          isDisabled && styles.optionCardDisabled,
        ]}
        onPress={() => {
          setSelectedMode(mode);
          setErrorMessage(null);
        }}
        disabled={isDisabled}
        activeOpacity={0.8}
      >
        <View style={styles.optionLeft}>
          <View
            style={[
              styles.radioOuter,
              isSelected && styles.radioOuterSelected,
            ]}
          >
            {isSelected ? <View style={styles.radioInner} /> : null}
          </View>
          <View style={styles.optionTextWrap}>
            <View style={styles.optionTitleRow}>
              <MaterialCommunityIcons
                name={icon}
                size={18}
                color={isSelected ? PALETTE.borderSelected : PALETTE.text}
              />
              <Text style={styles.optionTitle}>{title}</Text>
            </View>
            <Text style={styles.optionSubtitle}>{subtitle}</Text>
            {isCached ? (
              <View style={styles.cachedRow}>
                <View style={styles.cachedBadge}>
                  <MaterialCommunityIcons
                    name="cloud-check-outline"
                    size={13}
                    color={PALETTE.successText}
                  />
                  <Text style={styles.cachedBadgeText}>
                    Cached in cloud
                    {cacheMetaParts.length ? ` • ${cacheMetaParts.join(' • ')}` : ''}
                  </Text>
                </View>
              </View>
            ) : null}
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      onRequestClose={handleClose}
    >
      <View style={styles.overlay}>
        <View style={styles.sheet}>
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <View style={styles.headerIcon}>
                <MaterialCommunityIcons
                  name="headphones"
                  size={22}
                  color={PALETTE.pillText}
                />
              </View>
              <View style={styles.headerTitleWrap}>
                <Text style={styles.title}>Download Deck MP3</Text>
                <Text style={styles.subtitle} numberOfLines={1}>
                  {deck?.name || 'Deck'}
                </Text>
              </View>
            </View>

            <TouchableOpacity
              accessibilityLabel="Close download modal"
              style={[styles.closeButton, isWorking && styles.disabledOpacity]}
              onPress={handleClose}
              disabled={isWorking}
            >
              <MaterialCommunityIcons name="close" size={20} color={PALETTE.textMuted} />
            </TouchableOpacity>
          </View>

          <ScrollView
            style={styles.bodyScroll}
            contentContainerStyle={styles.bodyContent}
            showsVerticalScrollIndicator={false}
          >
            <View style={styles.flowBanner}>
              <MaterialCommunityIcons
                name="playlist-music-outline"
                size={18}
                color={PALETTE.pillText}
              />
              <Text style={styles.flowBannerText}>
                Full listening flow: Word → Definition → Example Sentence with natural pauses.
              </Text>
            </View>

            <Text style={styles.sectionLabel}>Choose Cards to Include</Text>

            {renderOptionCard({
              mode: 'all',
              title: 'All Cards',
              icon: 'cards-outline',
              info: allInfo,
            })}

            {renderOptionCard({
              mode: 'unknown',
              title: 'Unknown Cards Only',
              icon: 'brain',
              info: unknownInfo,
            })}

            {!hasAnyDeckAudio ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons
                  name="volume-off"
                  size={18}
                  color={PALETTE.warnText}
                />
                <View style={styles.warnTextWrap}>
                  <Text style={styles.warnText}>
                    No card audio has been generated for this deck yet. Generate audio first to export a single MP3.
                  </Text>
                  {onGenerateAudio ? (
                    <TouchableOpacity
                      style={styles.inlineActionBtn}
                      onPress={() => {
                        onClose?.();
                        onGenerateAudio();
                      }}
                    >
                      <Text style={styles.inlineActionText}>Generate Audio Now</Text>
                    </TouchableOpacity>
                  ) : null}
                </View>
              </View>
            ) : selectedInfo.summary.cardsWithoutAudioCount > 0 ? (
              <View style={styles.warnBox}>
                <MaterialCommunityIcons
                  name="information-outline"
                  size={18}
                  color={PALETTE.warnText}
                />
                <View style={styles.warnTextWrap}>
                  <Text style={styles.warnText}>
                    {selectedInfo.summary.cardsWithoutAudioCount} card(s) without audio will be skipped. Run Generate Audio first if you want every card included.
                  </Text>
                </View>
              </View>
            ) : null}

            {isWorking && progress ? (
              <View style={styles.progressBox}>
                <View style={styles.progressHeaderRow}>
                  <ActivityIndicator size="small" color={PALETTE.borderSelected} />
                  <Text style={styles.progressLabel}>{progress.message}</Text>
                  <Text style={styles.progressPercent}>
                    {Math.min(100, Math.max(0, progress.percent || 0))}%
                  </Text>
                </View>
                <View style={styles.progressTrack}>
                  <View
                    style={[
                      styles.progressFill,
                      { width: `${Math.min(100, Math.max(5, progress.percent || 5))}%` },
                    ]}
                  />
                </View>
              </View>
            ) : null}

            {errorMessage ? (
              <View style={styles.errorBox}>
                <MaterialCommunityIcons
                  name="alert-circle-outline"
                  size={18}
                  color={PALETTE.errorText}
                />
                <Text style={styles.errorText}>{errorMessage}</Text>
              </View>
            ) : null}

            {currentReady && !isWorking ? (
              <View style={styles.readyBox}>
                <View style={styles.readyHeaderRow}>
                  <MaterialCommunityIcons
                    name="check-circle"
                    size={20}
                    color={PALETTE.successText}
                  />
                  <Text style={styles.readyTitle}>
                    {currentReady.fromCache
                      ? 'Downloaded from Cloud Cache'
                      : currentReady.cachedInCloud
                        ? 'MP3 Ready & Cached in Cloud'
                        : 'MP3 Ready'}
                  </Text>
                </View>
                <Text style={styles.readyMeta}>
                  {[
                    `${currentReady.cardCount} card${currentReady.cardCount === 1 ? '' : 's'}`,
                    currentReady.durationSeconds
                      ? formatDuration(currentReady.durationSeconds)
                      : null,
                    currentReady.fileSizeBytes
                      ? formatFileSize(currentReady.fileSizeBytes)
                      : null,
                  ]
                    .filter(Boolean)
                    .join(' • ')}
                </Text>
                <Text style={styles.readyFilename} numberOfLines={1}>
                  {currentReady.filename}
                </Text>
                <Text style={styles.readyHint}>
                  If your browser didn&apos;t save automatically, tap Save MP3 File below.
                </Text>
              </View>
            ) : null}
          </ScrollView>

          <View style={styles.footer}>
            {currentReady && !isWorking ? (
              <TouchableOpacity
                style={styles.primaryButtonWrap}
                onPress={handleSaveAgainSync}
                activeOpacity={0.85}
              >
                <LinearGradient
                  colors={['#1CC97B', '#39D98A']}
                  start={{ x: 0, y: 0.5 }}
                  end={{ x: 1, y: 0.5 }}
                  style={styles.primaryButton}
                >
                  <MaterialCommunityIcons name="download" size={19} color="#FFFFFF" />
                  <Text style={styles.primaryButtonText}>Save MP3 File</Text>
                </LinearGradient>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={[
                  styles.primaryButtonWrap,
                  (!canDownloadSelected || isWorking) && styles.disabledOpacity,
                ]}
                onPress={handleBuildAndDownload}
                disabled={!canDownloadSelected || isWorking}
                activeOpacity={0.85}
              >
                <LinearGradient
                  colors={[PALETTE.accentStart, PALETTE.accentEnd]}
                  start={{ x: 0, y: 0.5 }}
                  end={{ x: 1, y: 0.5 }}
                  style={styles.primaryButton}
                >
                  {isWorking ? (
                    <ActivityIndicator size="small" color="#FFFFFF" />
                  ) : (
                    <MaterialCommunityIcons name="download" size={19} color="#FFFFFF" />
                  )}
                  <Text style={styles.primaryButtonText}>
                    {isWorking
                      ? 'Preparing MP3...'
                      : selectedInfo.isCached
                        ? 'Download Cached MP3'
                        : 'Create & Download MP3'}
                  </Text>
                </LinearGradient>
              </TouchableOpacity>
            )}
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    backgroundColor: PALETTE.overlay,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  sheet: {
    width: '100%',
    maxWidth: 460,
    maxHeight: '88%',
    backgroundColor: PALETTE.surface,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: 'rgba(226, 232, 255, 0.95)',
    overflow: 'hidden',
    shadowColor: '#0D1431',
    shadowOpacity: 0.34,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: '#EAEEFF',
  },
  headerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    paddingRight: 10,
    gap: 12,
  },
  headerIcon: {
    width: 42,
    height: 42,
    borderRadius: 14,
    backgroundColor: PALETTE.pillBg,
    borderWidth: 1,
    borderColor: PALETTE.border,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitleWrap: {
    flex: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: '800',
    color: PALETTE.text,
  },
  subtitle: {
    fontSize: 13,
    color: PALETTE.textMuted,
    marginTop: 2,
  },
  closeButton: {
    width: 34,
    height: 34,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F3F5FF',
  },
  bodyScroll: {
    flexGrow: 0,
  },
  bodyContent: {
    padding: 18,
    gap: 12,
  },
  flowBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: PALETTE.pillBg,
    borderWidth: 1,
    borderColor: PALETTE.border,
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  flowBannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    color: PALETTE.text,
    fontWeight: '600',
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    color: PALETTE.textMuted,
    marginTop: 4,
  },
  optionCard: {
    backgroundColor: PALETTE.cardBg,
    borderRadius: 16,
    padding: 14,
    borderWidth: 1.5,
    borderColor: PALETTE.border,
  },
  optionCardSelected: {
    backgroundColor: PALETTE.cardSelectedBg,
    borderColor: PALETTE.borderSelected,
  },
  optionCardDisabled: {
    opacity: 0.5,
  },
  optionLeft: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
  },
  radioOuter: {
    width: 20,
    height: 20,
    borderRadius: 999,
    borderWidth: 2,
    borderColor: '#AEB6DF',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 2,
  },
  radioOuterSelected: {
    borderColor: PALETTE.borderSelected,
  },
  radioInner: {
    width: 10,
    height: 10,
    borderRadius: 999,
    backgroundColor: PALETTE.borderSelected,
  },
  optionTextWrap: {
    flex: 1,
  },
  optionTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  optionTitle: {
    fontSize: 15,
    fontWeight: '800',
    color: PALETTE.text,
  },
  optionSubtitle: {
    fontSize: 13,
    color: PALETTE.textMuted,
    marginTop: 3,
  },
  cachedRow: {
    flexDirection: 'row',
    marginTop: 8,
  },
  cachedBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: PALETTE.successBg,
    borderWidth: 1,
    borderColor: PALETTE.successBorder,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  cachedBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: PALETTE.successText,
  },
  warnBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: PALETTE.warnBg,
    borderWidth: 1,
    borderColor: PALETTE.warnBorder,
    borderRadius: 14,
    padding: 12,
  },
  warnTextWrap: {
    flex: 1,
    gap: 8,
  },
  warnText: {
    fontSize: 13,
    lineHeight: 18,
    color: PALETTE.warnText,
  },
  inlineActionBtn: {
    alignSelf: 'flex-start',
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: PALETTE.warnBorder,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  inlineActionText: {
    fontSize: 12,
    fontWeight: '800',
    color: PALETTE.warnText,
  },
  progressBox: {
    backgroundColor: '#F3F6FF',
    borderWidth: 1,
    borderColor: PALETTE.border,
    borderRadius: 14,
    padding: 12,
    gap: 8,
  },
  progressHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  progressLabel: {
    flex: 1,
    fontSize: 13,
    fontWeight: '700',
    color: PALETTE.text,
  },
  progressPercent: {
    fontSize: 12,
    fontWeight: '800',
    color: PALETTE.pillText,
  },
  progressTrack: {
    height: 8,
    borderRadius: 999,
    backgroundColor: '#DDE3FF',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 999,
    backgroundColor: PALETTE.borderSelected,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: PALETTE.errorBg,
    borderWidth: 1,
    borderColor: PALETTE.errorBorder,
    borderRadius: 14,
    padding: 12,
  },
  errorText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    color: PALETTE.errorText,
  },
  readyBox: {
    backgroundColor: PALETTE.successBg,
    borderWidth: 1,
    borderColor: PALETTE.successBorder,
    borderRadius: 16,
    padding: 14,
    gap: 4,
  },
  readyHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  readyTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: PALETTE.successText,
  },
  readyMeta: {
    fontSize: 13,
    fontWeight: '700',
    color: '#1E6B44',
    marginTop: 2,
  },
  readyFilename: {
    fontSize: 12,
    color: '#2F7A54',
  },
  readyHint: {
    fontSize: 12,
    color: '#3E8260',
    marginTop: 4,
  },
  footer: {
    paddingHorizontal: 18,
    paddingTop: 12,
    paddingBottom: 18,
    borderTopWidth: 1,
    borderTopColor: '#EAEEFF',
  },
  primaryButtonWrap: {
    borderRadius: 16,
    overflow: 'hidden',
  },
  primaryButton: {
    minHeight: 48,
    paddingHorizontal: 18,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '800',
  },
  disabledOpacity: {
    opacity: 0.48,
  },
});
