const supabase = require("../config/supabaseClient");
const QRCode = require("qrcode");
const {
  imageDeliveryUrl,
  signedDeliveryUrl,
  videoDeliveryUrl,
} = require("../services/cloudinaryDelivery");
const { generateEventCode } = require("../utils/eventCode");
const { generateUniqueEventSlug } = require("../utils/eventSlug");
const { normalizeEventTypeCode } = require("../utils/eventTypes");
const { normalizePackageKey } = require("../services/pricingService");
const cloudinary = require("../config/cloudinary");
const {
  MemoryBookPdfError,
  buildEventMemoryBookPdf,
  createMemoryBookFileName,
} = require("../services/eventMemoryBookPdf");
const {
  EventArchiveError,
  createArchiveTicket,
  normalizeArchiveOptions,
  streamEventArchive,
  verifyArchiveTicket,
} = require("../services/eventArchiveService");
const {
  EventHighlightsError,
  loadEventHighlightsData,
} = require("../services/eventHighlightsService");
const {
  EventStatisticsError,
  loadEventStatisticsData,
} = require("../services/eventStatisticsService");
const {
  deleteImagePair,
  getOriginalObjectBuffer,
  uploadImagePair,
} = require("../services/r2MediaService");

function cleanOptionalText(value, maxLength) {
  if (typeof value !== "string") {
    return null;
  }

  const cleaned = value.trim();
  return cleaned ? cleaned.slice(0, maxLength) : null;
}


function normalizeOptionalUploadLimit(value) {
  if (value === null || value === undefined || value === "") {
    return { value: null, error: null };
  }

  const parsed = Number(value);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 9999) {
    return {
      value: null,
      error:
        "Upload limit must be between 1 and 9999 or left blank for unlimited.",
    };
  }

  return { value: parsed, error: null };
}

function normalizeEditableEventDate(value) {
  if (value === null || value === undefined || value === "") {
    return { value: null, error: null };
  }

  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return {
      value: null,
      error: "Event tarihi YYYY-MM-DD formatında olmalıdır.",
    };
  }

  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));

  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return {
      value: null,
      error: "Event tarihi geçersiz.",
    };
  }

  return { value, error: null };
}


function normalizeEditableEventTime(value) {
  if (value === null || value === undefined || value === "") {
    return { value: null, minutes: null, error: null };
  }

  if (typeof value !== "string") {
    return {
      value: null,
      minutes: null,
      error: "Invalid event time.",
    };
  }

  const match = value.trim().match(/^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);

  if (!match) {
    return {
      value: null,
      minutes: null,
      error: "Invalid event time.",
    };
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2]);

  return {
    value: `${match[1]}:${match[2]}:00`,
    minutes: hours * 60 + minutes,
    error: null,
  };
}


function normalizeEventCoordinates(latitudeValue, longitudeValue) {
  const latitudeMissing =
    latitudeValue === null ||
    latitudeValue === undefined ||
    latitudeValue === "";
  const longitudeMissing =
    longitudeValue === null ||
    longitudeValue === undefined ||
    longitudeValue === "";

  if (latitudeMissing && longitudeMissing) {
    return {
      latitude: null,
      longitude: null,
      error: null,
    };
  }

  if (latitudeMissing || longitudeMissing) {
    return {
      latitude: null,
      longitude: null,
      error: "Harita konumu için enlem ve boylam birlikte gönderilmelidir.",
    };
  }

  const latitude = Number(latitudeValue);
  const longitude = Number(longitudeValue);

  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return {
      latitude: null,
      longitude: null,
      error: "Seçilen harita konumu geçersiz.",
    };
  }

  return {
    latitude: Number(latitude.toFixed(7)),
    longitude: Number(longitude.toFixed(7)),
    error: null,
  };
}

async function createQrCodeUrl(eventCode) {
  const frontendUrl = (
    process.env.FRONTEND_URL || "http://127.0.0.1:5500/frontend"
  ).replace(/\/$/, "");

  const joinUrl = `${frontendUrl}/index.html?code=${encodeURIComponent(
    eventCode,
  )}`;

  return QRCode.toDataURL(joinUrl, { width: 260, margin: 1, errorCorrectionLevel: "M" });
}

async function generateUniqueEventCode() {
  let eventCode = generateEventCode();

  for (let i = 0; i < 20; i++) {
    const { data, error } = await supabase
      .from("event")
      .select("event_id")
      .eq("event_code", eventCode)
      .maybeSingle();

    if (error) {
      throw new Error(error.message);
    }

    if (!data) {
      return eventCode;
    }

    eventCode = generateEventCode();
  }

  throw new Error("Benzersiz event kodu oluşturulamadı.");
}

async function getPacketLevelId(packageName) {
  const normalizedPackage = normalizePackageKey(packageName);
  let packetName = "Free";

  // The current database has Free / Plus / Premium packet levels.
  // Mini and Plus remain separate commercial packages, but both map to the
  // existing Plus capability level until package-specific quota enforcement
  // is introduced in the database.
  if (normalizedPackage === "mini" || normalizedPackage === "plus") {
    packetName = "Plus";
  }

  if (normalizedPackage === "premium") {
    packetName = "Premium";
  }

  const { data, error } = await supabase
    .from("packet_level")
    .select("packet_level_id, packet_name")
    .eq("packet_name", packetName)
    .maybeSingle();

  if (error) {
    throw new Error(error.message);
  }

  if (!data) {
    throw new Error("Paket seviyesi bulunamadı.");
  }

  return data.packet_level_id;
}

async function deleteEventCover(publicId, deliveryType = "authenticated") {
  if (!publicId) {
    return;
  }

  try {
    await cloudinary.uploader.destroy(publicId, {
      resource_type: "image",
      type: deliveryType,
      invalidate: true,
    });
  } catch (error) {
    console.error("Event cover cleanup failed:", error.message);
  }
}

function getCloudinaryPublicId(mediaUrl) {
  if (!mediaUrl || !/\/(?:upload|authenticated)\//.test(mediaUrl)) {
    return null;
  }

  try {
    const url = new URL(mediaUrl);
    const afterUpload = url.pathname.split(/\/(?:upload|authenticated)\//)[1];

    if (!afterUpload) {
      return null;
    }

    const withoutVersion = afterUpload.replace(/^v\d+\//, "");
    return decodeURIComponent(withoutVersion.replace(/\.[^/.]+$/, ""));
  } catch (error) {
    return null;
  }
}

function getCloudinaryDeliveryType(mediaUrl) {
  return /\/(?:image|video)\/upload\//.test(String(mediaUrl || ""))
    ? "upload"
    : "authenticated";
}

function buildR2EventCoverFields(asset) {
  return {
    event_cover_url: asset.displayUrl,
    event_cover_storage_provider: "r2",
    event_cover_r2_original_key: asset.originalKey,
    event_cover_r2_display_key: asset.displayKey,
    event_cover_original_bytes: asset.originalBytes,
    event_cover_display_bytes: asset.displayBytes,
    event_cover_original_mime_type: asset.originalContentType,
    event_cover_display_mime_type: asset.displayContentType,
  };
}

function clearedEventCoverFields() {
  return {
    event_cover_url: null,
    event_cover_storage_provider: null,
    event_cover_r2_original_key: null,
    event_cover_r2_display_key: null,
    event_cover_original_bytes: null,
    event_cover_display_bytes: null,
    event_cover_original_mime_type: null,
    event_cover_display_mime_type: null,
  };
}

async function cleanupStoredEventCover(event) {
  if (!event) return;

  if (
    event.event_cover_storage_provider === "r2" ||
    event.event_cover_r2_original_key ||
    event.event_cover_r2_display_key
  ) {
    await deleteImagePair({
      originalKey: event.event_cover_r2_original_key,
      displayKey: event.event_cover_r2_display_key,
    });
    return;
  }

  await deleteEventCover(
    getCloudinaryPublicId(event.event_cover_url),
    getCloudinaryDeliveryType(event.event_cover_url),
  );
}

const createEvent = async (req, res) => {
  let uploadedCoverAsset = null;
  let createdEventId = null;

  try {
    const userId = req.user.user_id;

    const { data: eventOwner, error: eventOwnerError } = await supabase
      .from("users")
      .select("user_id, is_user_active, is_email_verified")
      .eq("user_id", userId)
      .maybeSingle();

    if (eventOwnerError) {
      return res.status(500).json({
        success: false,
        message: "Kullanıcı doğrulama durumu kontrol edilemedi.",
        error: eventOwnerError.message,
      });
    }

    if (!eventOwner || !eventOwner.is_user_active) {
      return res.status(403).json({
        success: false,
        message: "Bu kullanıcı hesabı aktif değil.",
        code: "USER_NOT_ACTIVE",
      });
    }

    if (!eventOwner.is_email_verified) {
      return res.status(403).json({
        success: false,
        message: "Etkinlik oluşturmak için e-posta adresinizi doğrulayın.",
        code: "EMAIL_NOT_VERIFIED",
      });
    }

    let requestBody = req.body || {};

    if (typeof requestBody.payload === "string") {
      try {
        requestBody = JSON.parse(requestBody.payload);
      } catch (error) {
        return res.status(400).json({
          success: false,
          message: "Event bilgileri geçersiz.",
          code: "INVALID_EVENT_PAYLOAD",
        });
      }
    }

    const {
      eventName,
      event_name,
      event_type_code,
      event_location,
      event_address,
      event_latitude,
      event_longitude,
      event_date,
      event_start_time,
      event_finish_time,
      description,
      eventPackage,
      packageName,
      settings,
    } = requestBody;

    const finalEventName = event_name || eventName;
    const eventTypeCode = normalizeEventTypeCode(event_type_code, { required: true });

    if (!finalEventName || finalEventName.trim() === "") {
      return res.status(400).json({
        success: false,
        message: "Event adı zorunludur.",
      });
    }

    const coordinates = normalizeEventCoordinates(
      event_latitude,
      event_longitude,
    );

    if (coordinates.error) {
      return res.status(400).json({
        success: false,
        message: coordinates.error,
        code: "INVALID_EVENT_COORDINATES",
      });
    }

    const uploadLimit = normalizeOptionalUploadLimit(
      settings?.max_upload_per_guest,
    );

    if (uploadLimit.error) {
      return res.status(400).json({
        success: false,
        message: uploadLimit.error,
        code: "INVALID_UPLOAD_LIMIT",
      });
    }

    const selectedPackage = normalizePackageKey(
      eventPackage || packageName || "free",
    );
    const packetLevelId = await getPacketLevelId(selectedPackage);

    const eventCode = await generateUniqueEventCode();
    const eventSlug = await generateUniqueEventSlug(finalEventName);
    const qrCodeUrl = await createQrCodeUrl(eventCode);

    const { data: newEvent, error: eventError } = await supabase
      .from("event")
      .insert([
        {
          event_name: finalEventName.trim(),
          event_slug: eventSlug,
          event_type_code: eventTypeCode,
          event_location: cleanOptionalText(event_location, 160),
          event_address: cleanOptionalText(event_address, 500),
          event_latitude: coordinates.latitude,
          event_longitude: coordinates.longitude,
          user_id: userId,
          packet_level_id: packetLevelId,
          package_key: selectedPackage,
          event_date: event_date || null,
          event_start_time: event_start_time || null,
          event_finish_time: event_finish_time || null,
          event_code: eventCode,
          qr_code_url: qrCodeUrl,
          event_cover_url: null,
          event_cover_storage_provider: null,
          description: description || null,
          is_event_active: true,
          is_event_private: true,
        },
      ])
      .select(
        "event_id, event_name, event_slug, event_type_code, event_location, event_address, event_latitude, event_longitude, event_created_at, is_event_active, is_event_private, event_date, event_start_time, event_finish_time, event_code, qr_code_url, description, event_cover_url, package_key",
      )
      .single();

    if (eventError || !newEvent) {
      return res.status(500).json({
        success: false,
        message: "Event oluşturulurken hata oluştu.",
        error: eventError?.message || "Oluşturulan event alınamadı.",
      });
    }

    createdEventId = newEvent.event_id;

    if (req.file) {
      uploadedCoverAsset = await uploadImagePair(req.file, newEvent.event_id, {
        kind: "cover",
      });

      const { data: coverEvent, error: coverError } = await supabase
        .from("event")
        .update(buildR2EventCoverFields(uploadedCoverAsset))
        .eq("event_id", newEvent.event_id)
        .eq("user_id", userId)
        .select(
          "event_id, event_name, event_slug, event_type_code, event_location, event_address, event_latitude, event_longitude, event_created_at, is_event_active, is_event_private, event_date, event_start_time, event_finish_time, event_code, qr_code_url, description, event_cover_url, package_key",
        )
        .single();

      if (coverError || !coverEvent) {
        await deleteImagePair({
          originalKey: uploadedCoverAsset.originalKey,
          displayKey: uploadedCoverAsset.displayKey,
        });
        uploadedCoverAsset = null;

        await supabase.from("event").delete().eq("event_id", newEvent.event_id);
        createdEventId = null;

        return res.status(500).json({
          success: false,
          message: "Etkinlik fotoğrafı R2'ye kaydedildi ancak event güncellenemedi.",
          error: coverError?.message || "Güncellenen event alınamadı.",
        });
      }

      Object.assign(newEvent, coverEvent);
    }

    const eventSettings = settings || {};

    const { error: settingsError } = await supabase
      .from("event_settings")
      .insert([
        {
          event_id: newEvent.event_id,
          allow_upload: eventSettings.allow_upload ?? true,
          only_users: eventSettings.only_users ?? false,
          allow_comments: eventSettings.allow_comments ?? true,
          allow_likes: eventSettings.allow_likes ?? true,
          require_approval: eventSettings.require_approval ?? false,
          allow_gallery_view: eventSettings.allow_gallery_view ?? true,
          max_storage_per_guest: eventSettings.max_storage_per_guest ?? 500,
          max_upload_per_guest: uploadLimit.value,
        },
      ]);

    if (settingsError) {
      await supabase.from("event").delete().eq("event_id", newEvent.event_id);

      if (uploadedCoverAsset) {
        await deleteImagePair({
          originalKey: uploadedCoverAsset.originalKey,
          displayKey: uploadedCoverAsset.displayKey,
        });
        uploadedCoverAsset = null;
      }

      createdEventId = null;

      return res.status(500).json({
        success: false,
        message: "Event ayarları oluşturulurken hata oluştu.",
        error: settingsError.message,
      });
    }

    // Ownership has moved to the event row. From this point forward normal
    // event cleanup paths are responsible for the R2 objects.
    uploadedCoverAsset = null;

    return res.status(201).json({
      success: true,
      message: "Event başarıyla oluşturuldu.",
      event: newEvent,
    });
  } catch (error) {
    if (createdEventId) {
      await supabase.from("event").delete().eq("event_id", createdEventId);
    }

    if (uploadedCoverAsset) {
      await deleteImagePair({
        originalKey: uploadedCoverAsset.originalKey,
        displayKey: uploadedCoverAsset.displayKey,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Sunucu hatası.",
      error: error.message,
    });
  }
};


const getEventByCode = async (req, res) => {
  try {
    const eventCode = req.params.eventCode?.trim().toUpperCase();

    if (!eventCode) {
      return res.status(400).json({
        success: false,
        message: "Event kodu zorunludur.",
      });
    }

    const { data: event, error } = await supabase
      .from("event")
      .select(
        "event_id, event_name, event_slug, event_type_code, event_location, event_address, event_latitude, event_longitude, event_created_at, is_event_active, is_event_private, event_date, event_start_time, event_finish_time, event_code, qr_code_url, description, event_cover_url",
      )
      .eq("event_code", eventCode)
      .eq("is_event_active", true)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        message: "Event aranırken hata oluştu.",
        error: error.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı.",
      });
    }

    const { data: settings, error: settingsError } = await supabase
      .from("event_settings")
      .select("allow_gallery_view, allow_upload, only_users, require_approval")
      .eq("event_id", event.event_id)
      .maybeSingle();

    if (settingsError) {
      return res.status(500).json({
        success: false,
        message: "Event ayarları alınırken hata oluştu.",
        error: settingsError.message,
      });
    }

    const eventWithSettings = {
      ...event,
      allow_gallery_view: settings?.allow_gallery_view !== false,
      allow_upload: settings?.allow_upload !== false,
      only_users: settings?.only_users === true,
      require_approval: settings?.require_approval === true,
    };

    return res.status(200).json({
      success: true,
      event: eventWithSettings,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Sunucu hatası.",
      error: error.message,
    });
  }
};

async function loadEventMediaForUi(eventId, { approvedOnly = false } = {}) {
  const mediaQuery = supabase
    .from("media")
    .select(
      `
      media_id,
      event_id,
      guest_id,
      media_type_id,
      media_url,
      message,
      media_status,
      media_created_at,
      storage_provider,
      r2_display_key,
      r2_poster_key,
      video_duration_seconds,
      video_width,
      video_height
    `,
    )
    .eq("event_id", eventId)
    .order("media_created_at", { ascending: false });

  if (approvedOnly) {
    mediaQuery.eq("media_status", "approved");
  }

  const [mediaResult, typeResult, guestResult] = await Promise.all([
    mediaQuery,
    supabase.from("media_type").select("media_type_id, media_type"),
    supabase
      .from("event_guests")
      .select("guest_id, guest_name")
      .eq("event_id", eventId),
  ]);

  if (mediaResult.error) throw mediaResult.error;
  if (typeResult.error) throw typeResult.error;
  if (guestResult.error) throw guestResult.error;

  const mediaTypeById = new Map(
    (typeResult.data || []).map((item) => [
      String(item.media_type_id),
      item.media_type,
    ]),
  );
  const guestNameById = new Map(
    (guestResult.data || []).map((item) => [
      String(item.guest_id),
      item.guest_name,
    ]),
  );

  return (mediaResult.data || []).map((item) => ({
    ...item,
    media_type: mediaTypeById.get(String(item.media_type_id)) || null,
    media_type_name: mediaTypeById.get(String(item.media_type_id)) || null,
    guest_name: guestNameById.get(String(item.guest_id)) || null,
  }));
}

const getEventDetail = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    if (!eventId) {
      return res.status(400).json({
        success: false,
        message: "Event ID zorunludur.",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        "event_id, event_name, event_slug, event_type_code, event_location, event_address, event_latitude, event_longitude, event_created_at, is_event_active, is_event_private, event_date, event_start_time, event_finish_time, event_code, qr_code_url, description, event_cover_url, package_key, user_id",
      )
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event bilgisi alınırken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya bu evente erişim yetkin yok.",
      });
    }

    const { data: settings, error: settingsError } = await supabase
      .from("event_settings")
      .select("*")
      .eq("event_id", eventId)
      .maybeSingle();

    if (settingsError) {
      return res.status(500).json({
        success: false,
        message: "Event ayarları alınırken hata oluştu.",
        error: settingsError.message,
      });
    }

    let media;

    try {
      media = await loadEventMediaForUi(eventId);
    } catch (mediaError) {
      return res.status(500).json({
        success: false,
        message: "Event medyaları alınırken hata oluştu.",
        error: mediaError.message,
      });
    }

    return res.status(200).json({
      success: true,
      event,
      settings: {
        ...(settings || {}),
        is_event_active: event.is_event_active !== false,
      },
      media: media || [],
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Sunucu hatası.",
      error: error.message,
    });
  }
};

const updateEventCover = async (req, res) => {
  let uploadedCoverAsset = null;

  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    if (!eventId) {
      return res.status(400).json({
        success: false,
        message: "Event ID zorunludur.",
        code: "EVENT_ID_REQUIRED",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Yeni etkinlik fotoğrafı zorunludur.",
        code: "EVENT_COVER_REQUIRED",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        "event_id, event_code, event_cover_url, event_cover_storage_provider, event_cover_r2_original_key, event_cover_r2_display_key, user_id",
      )
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya fotoğrafı değiştirme yetkin yok.",
        code: "EVENT_NOT_FOUND_OR_FORBIDDEN",
      });
    }

    uploadedCoverAsset = await uploadImagePair(req.file, eventId, {
      kind: "cover",
    });

    const { data: updatedEvent, error: updateError } = await supabase
      .from("event")
      .update(buildR2EventCoverFields(uploadedCoverAsset))
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .select("event_id, event_code, event_cover_url")
      .single();

    if (updateError || !updatedEvent) {
      await deleteImagePair({
        originalKey: uploadedCoverAsset.originalKey,
        displayKey: uploadedCoverAsset.displayKey,
      });
      uploadedCoverAsset = null;

      return res.status(500).json({
        success: false,
        message: "Etkinlik fotoğrafı güncellenemedi.",
        error: updateError?.message || "Güncellenen event alınamadı.",
      });
    }

    // New cover is committed. Remove the previous R2 pair or legacy
    // Cloudinary cover only after the database update succeeds.
    uploadedCoverAsset = null;
    await cleanupStoredEventCover(event);

    return res.status(200).json({
      success: true,
      message: "Etkinlik fotoğrafı başarıyla güncellendi.",
      event: updatedEvent,
    });
  } catch (error) {
    if (uploadedCoverAsset) {
      await deleteImagePair({
        originalKey: uploadedCoverAsset.originalKey,
        displayKey: uploadedCoverAsset.displayKey,
      });
    }

    return res.status(500).json({
      success: false,
      message: "Etkinlik fotoğrafı güncellenemedi.",
      error: error.message,
    });
  }
};


const removeEventCover = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    if (!eventId) {
      return res.status(400).json({
        success: false,
        message: "Event ID zorunludur.",
        code: "EVENT_ID_REQUIRED",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        "event_id, event_code, event_cover_url, event_cover_storage_provider, event_cover_r2_original_key, event_cover_r2_display_key, user_id",
      )
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya fotoğrafı kaldırma yetkin yok.",
        code: "EVENT_NOT_FOUND_OR_FORBIDDEN",
      });
    }

    if (
      !event.event_cover_url &&
      !event.event_cover_r2_original_key &&
      !event.event_cover_r2_display_key
    ) {
      return res.status(200).json({
        success: true,
        message: "Etkinlikte kaldırılacak bir fotoğraf bulunmuyor.",
        event: {
          event_id: event.event_id,
          event_code: event.event_code,
          event_cover_url: null,
        },
      });
    }

    const { data: updatedEvent, error: updateError } = await supabase
      .from("event")
      .update(clearedEventCoverFields())
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .select("event_id, event_code, event_cover_url")
      .single();

    if (updateError || !updatedEvent) {
      return res.status(500).json({
        success: false,
        message: "Etkinlik fotoğrafı kaldırılamadı.",
        error: updateError?.message || "Güncellenen event alınamadı.",
      });
    }

    await cleanupStoredEventCover(event);

    return res.status(200).json({
      success: true,
      message: "Etkinlik fotoğrafı başarıyla kaldırıldı.",
      event: updatedEvent,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Etkinlik fotoğrafı kaldırılamadı.",
      error: error.message,
    });
  }
};


const updateEventBasicInfo = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;
    const {
      event_name,
      eventName,
      event_date,
      event_start_time,
      eventStartTime,
      event_finish_time,
      eventFinishTime,
      description,
    } = req.body || {};

    if (!eventId) {
      return res.status(400).json({
        success: false,
        message: "Event ID zorunludur.",
        code: "EVENT_ID_REQUIRED",
      });
    }

    const rawName = event_name ?? eventName;
    const finalEventName =
      typeof rawName === "string" ? rawName.trim() : "";

    if (!finalEventName) {
      return res.status(400).json({
        success: false,
        message: "Event adı zorunludur.",
        code: "EVENT_NAME_REQUIRED",
      });
    }

    if (finalEventName.length > 160) {
      return res.status(400).json({
        success: false,
        message: "Event adı en fazla 160 karakter olabilir.",
        code: "EVENT_NAME_TOO_LONG",
      });
    }

    const normalizedDate = normalizeEditableEventDate(event_date);
    const normalizedStartTime = normalizeEditableEventTime(
      event_start_time ?? eventStartTime,
    );
    const normalizedFinishTime = normalizeEditableEventTime(
      event_finish_time ?? eventFinishTime,
    );
    const normalizedDescription =
      typeof description === "string"
        ? description.trim() || null
        : description === null || description === undefined
          ? null
          : String(description).trim() || null;

    if (normalizedDate.error) {
      return res.status(400).json({
        success: false,
        message: normalizedDate.error,
        code: "INVALID_EVENT_DATE",
      });
    }

    if (normalizedStartTime.error || normalizedFinishTime.error) {
      return res.status(400).json({
        success: false,
        message: normalizedStartTime.error || normalizedFinishTime.error,
        code: "INVALID_EVENT_TIME",
      });
    }

    // Finish time may be earlier than the start time. In that case the
    // event is understood to continue past midnight into the following day.

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select("event_id, user_id, is_event_active, admin_suspended")
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message:
          "Event bulunamadı veya event bilgilerini değiştirme yetkin yok.",
        code: "EVENT_NOT_FOUND_OR_FORBIDDEN",
      });
    }

    // event_slug and event_code deliberately stay unchanged so current
    // gallery links and QR codes keep working after a rename.
    const { data: updatedEvent, error: updateError } = await supabase
      .from("event")
      .update({
        event_name: finalEventName,
        event_date: normalizedDate.value,
        event_start_time: normalizedStartTime.value,
        event_finish_time: normalizedFinishTime.value,
        description: normalizedDescription,
      })
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .select(
        "event_id, event_name, event_date, event_start_time, event_finish_time, description, event_slug, event_code",
      )
      .single();

    if (updateError || !updatedEvent) {
      return res.status(500).json({
        success: false,
        message: "Event bilgileri güncellenemedi.",
        error: updateError?.message || "Güncellenen event alınamadı.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Event bilgileri başarıyla güncellendi.",
      event: updatedEvent,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Event bilgileri güncellenemedi.",
      error: error.message,
    });
  }
};

const updateEventLocation = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;
    const {
      event_location,
      event_address,
      event_latitude,
      event_longitude,
    } = req.body || {};

    if (!eventId) {
      return res.status(400).json({
        success: false,
        message: "Event ID zorunludur.",
        code: "EVENT_ID_REQUIRED",
      });
    }

    const coordinates = normalizeEventCoordinates(
      event_latitude,
      event_longitude,
    );

    if (coordinates.error) {
      return res.status(400).json({
        success: false,
        message: coordinates.error,
        code: "INVALID_EVENT_COORDINATES",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select("event_id, user_id")
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya konumu değiştirme yetkin yok.",
        code: "EVENT_NOT_FOUND_OR_FORBIDDEN",
      });
    }

    const { data: updatedEvent, error: updateError } = await supabase
      .from("event")
      .update({
        event_location: cleanOptionalText(event_location, 160),
        event_address: cleanOptionalText(event_address, 500),
        event_latitude: coordinates.latitude,
        event_longitude: coordinates.longitude,
      })
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .select(
        "event_id, event_location, event_address, event_latitude, event_longitude",
      )
      .single();

    if (updateError || !updatedEvent) {
      return res.status(500).json({
        success: false,
        message: "Etkinlik konumu güncellenemedi.",
        error: updateError?.message || "Güncellenen event alınamadı.",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Etkinlik konumu başarıyla güncellendi.",
      event: updatedEvent,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Etkinlik konumu güncellenemedi.",
      error: error.message,
    });
  }
};

const updateEventSettings = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    const {
      allow_upload,
      only_users,
      allow_comments,
      allow_likes,
      require_approval,
      allow_gallery_view,
      is_event_active,
      max_storage_per_guest,
      max_upload_per_guest,
    } = req.body;

    const uploadLimit = normalizeOptionalUploadLimit(max_upload_per_guest);

    if (uploadLimit.error) {
      return res.status(400).json({
        success: false,
        message: uploadLimit.error,
        code: "INVALID_UPLOAD_LIMIT",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select("event_id, user_id, admin_suspended")
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya bu evente erişim yetkin yok.",
      });
    }

    if (event.admin_suspended === true && is_event_active === true) {
      return res.status(423).json({
        success: false,
        message:
          "This event is suspended by SnapUp administration and cannot be reactivated by the event owner.",
        code: "EVENT_ADMIN_SUSPENDED",
      });
    }

    const nextActiveState =
      event.admin_suspended === true
        ? false
        : is_event_active !== false;

    const { error: activeStateError } = await supabase
      .from("event")
      .update({ is_event_active: nextActiveState })
      .eq("event_id", eventId)
      .eq("user_id", userId);

    if (activeStateError) {
      return res.status(500).json({
        success: false,
        message: "Event aktiflik durumu güncellenemedi.",
        error: activeStateError.message,
      });
    }

    const settingsPayload = {
      event_id: eventId,
      allow_upload: allow_upload ?? true,
      only_users: only_users ?? false,
      allow_comments: allow_comments ?? true,
      allow_likes: allow_likes ?? true,
      require_approval: require_approval ?? false,
      allow_gallery_view: allow_gallery_view !== false,
      max_storage_per_guest: Number(max_storage_per_guest) || 500,
      max_upload_per_guest: uploadLimit.value,
      settings_updated_at: new Date().toISOString(),
    };

    const { data: updatedSettings, error: settingsError } = await supabase
      .from("event_settings")
      .upsert(settingsPayload, {
        onConflict: "event_id",
      })
      .select("*")
      .single();

    if (settingsError) {
      return res.status(500).json({
        success: false,
        message: "Event ayarları güncellenirken hata oluştu.",
        error: settingsError.message,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Event ayarları güncellendi.",
      settings: {
        ...updatedSettings,
        is_event_active: nextActiveState,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Sunucu hatası.",
      error: error.message,
    });
  }
};

const deleteEvent = async (req, res) => {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        "event_id, user_id, event_cover_url, event_cover_storage_provider, event_cover_r2_original_key, event_cover_r2_display_key",
      )
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event kontrol edilirken hata oluştu.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event bulunamadı veya bu eventi silme yetkin yok.",
      });
    }

    const { data: r2MediaRows, error: r2MediaError } = await supabase
      .from("media")
      .select("r2_original_key, r2_display_key, r2_poster_key")
      .eq("event_id", eventId)
      .eq("storage_provider", "r2");

    if (r2MediaError) {
      return res.status(500).json({
        success: false,
        message: "Event media cleanup data could not be prepared.",
        error: r2MediaError.message,
      });
    }

    const { data: queuedVideoRows, error: queuedVideoError } = await supabase
      .from("video_processing_jobs")
      .select("original_key, display_key, poster_key, status")
      .eq("event_id", eventId)
      .in("status", ["queued", "processing", "failed"]);

    if (queuedVideoError) {
      return res.status(500).json({
        success: false,
        message: "Queued video cleanup data could not be prepared.",
        error: queuedVideoError.message,
      });
    }

    const { error: deleteError } = await supabase
      .from("event")
      .delete()
      .eq("event_id", eventId)
      .eq("user_id", userId);

    if (deleteError) {
      return res.status(500).json({
        success: false,
        message: "Event silinirken hata oluştu.",
        error: deleteError.message,
      });
    }

    await cleanupStoredEventCover(event);

    const r2CleanupResults = await Promise.allSettled([
      ...(r2MediaRows || []).map((item) =>
        deleteImagePair({
          originalKey: item.r2_original_key,
          displayKey: item.r2_display_key,
          posterKey: item.r2_poster_key,
        }),
      ),
      ...(queuedVideoRows || []).map((item) =>
        deleteImagePair({
          originalKey: item.original_key,
          displayKey: item.display_key,
          posterKey: item.poster_key,
        }),
      ),
    ]);

    const r2CleanupFailures = r2CleanupResults.filter(
      (result) => result.status === "rejected",
    );

    if (r2CleanupFailures.length > 0) {
      console.error(
        `R2 event cleanup failed for ${r2CleanupFailures.length} media item(s).`,
      );
    }

    return res.status(200).json({
      success: true,
      message: "Event başarıyla silindi.",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Sunucu hatası.",
      error: error.message,
    });
  }
};

async function getEventGuests(req, res) {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select("event_id, user_id")
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event ownership could not be checked.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to view guests for this event.",
      });
    }

    const { data: guests, error: guestsError } = await supabase
      .from("event_guests")
      .select("*")
      .eq("event_id", eventId)
      .order("guest_name", { ascending: true });

    if (guestsError) {
      return res.status(500).json({
        success: false,
        message: "Guests could not be loaded.",
        error: guestsError.message,
      });
    }

    const { data: media, error: mediaError } = await supabase
      .from("media")
      .select("guest_id, media_status")
      .eq("event_id", eventId);

    if (mediaError) {
      return res.status(500).json({
        success: false,
        message: "Guest media counts could not be loaded.",
        error: mediaError.message,
      });
    }

    const guestNameMap = new Map();

    (guests || []).forEach((guest) => {
      const normalizedName = String(guest.guest_name || "")
        .trim()
        .toLowerCase();

      if (!normalizedName) {
        return;
      }

      if (!guestNameMap.has(normalizedName)) {
        guestNameMap.set(normalizedName, {
          ...guest,
          duplicate_guest_ids: [guest.guest_id],
          total_uploads: 0,
          pending_uploads: 0,
          approved_uploads: 0,
          rejected_uploads: 0,
        });

        return;
      }

      const existingGuest = guestNameMap.get(normalizedName);

      existingGuest.duplicate_guest_ids.push(guest.guest_id);
    });

    const groupedGuests = Array.from(guestNameMap.values()).map((guest) => {
      const guestMedia = (media || []).filter((item) =>
        guest.duplicate_guest_ids.includes(item.guest_id),
      );

      return {
        ...guest,
        total_uploads: guestMedia.length,
        pending_uploads: guestMedia.filter(
          (item) => item.media_status === "pending",
        ).length,
        approved_uploads: guestMedia.filter(
          (item) => item.media_status === "approved",
        ).length,
        rejected_uploads: guestMedia.filter(
          (item) => item.media_status === "rejected",
        ).length,
      };
    });

    groupedGuests.sort((a, b) =>
      String(a.guest_name || "").localeCompare(
        String(b.guest_name || ""),
        "tr",
      ),
    );

    return res.status(200).json({
      success: true,
      guests: groupedGuests,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Guests loading failed.",
      error: error.message,
    });
  }
}

const EVENT_HIGHLIGHTS_SELECT = `
  event_id,
  event_name,
  event_date,
  event_start_time,
  event_finish_time,
  event_code,
  event_cover_url,
  package_key,
  storage_consumed_bytes,
  storage_limit_override_bytes,
  is_event_active,
  admin_suspended
`;

function handleEventHighlightsError(res, error) {
  console.error("Event Highlights error:", {
    code: error.code,
    message: error.message,
  });

  const statusCode =
    error instanceof EventHighlightsError ? error.statusCode : 500;

  return res.status(statusCode).json({
    success: false,
    message:
      statusCode < 500
        ? error.message
        : "Event Highlights could not be loaded.",
    code: error.code || "EVENT_HIGHLIGHTS_FAILED",
  });
}

async function getHighlightsSharingStatus(event) {
  if (event.admin_suspended === true) return "EVENT_ADMIN_SUSPENDED";
  if (event.is_event_active !== false) return "HIGHLIGHTS_NOT_PUBLIC";

  const { data: settings, error } = await supabase
    .from("event_settings")
    .select("allow_gallery_view")
    .eq("event_id", event.event_id)
    .maybeSingle();

  if (error) {
    throw new EventHighlightsError(
      "Highlights access could not be checked.",
      "HIGHLIGHTS_ACCESS_CHECK_FAILED",
      500,
    );
  }

  return settings?.allow_gallery_view === true ? null : "HIGHLIGHTS_GALLERY_DISABLED";
}

async function buildEventHighlightsResponse(event, sharingStatus, { ownerPreview = false } = {}) {
  const highlights = await loadEventHighlightsData(supabase, event);
  const isPublic = sharingStatus === null;

  return {
    ...highlights,
    access: {
      owner_preview: ownerPreview,
      is_public: isPublic,
      shareable: isPublic,
      sharing_status: sharingStatus,
      event_code: event.event_code,
    },
  };
}

async function getOwnedEventHighlights(req, res) {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    if (!eventId) {
      throw new EventHighlightsError(
        "Event ID is required.",
        "HIGHLIGHTS_EVENT_ID_REQUIRED",
        400,
      );
    }

    const { data: event, error } = await supabase
      .from("event")
      .select(EVENT_HIGHLIGHTS_SELECT)
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      throw new EventHighlightsError(
        "Event ownership could not be checked.",
        "HIGHLIGHTS_EVENT_CHECK_FAILED",
        500,
      );
    }

    if (!event) {
      throw new EventHighlightsError(
        "Event not found or you do not have permission.",
        "HIGHLIGHTS_EVENT_NOT_FOUND",
        404,
      );
    }

    const sharingStatus = await getHighlightsSharingStatus(event);
    const payload = await buildEventHighlightsResponse(event, sharingStatus, {
      ownerPreview: true,
    });

    return res.status(200).json({ success: true, ...payload });
  } catch (error) {
    return handleEventHighlightsError(res, error);
  }
}

function handleEventStatisticsError(res, error) {
  console.error("Event Statistics error:", {
    code: error.code,
    message: error.message,
  });

  const statusCode =
    error instanceof EventStatisticsError ? error.statusCode : 500;

  return res.status(statusCode).json({
    success: false,
    message:
      statusCode < 500
        ? error.message
        : "Event statistics could not be loaded.",
    code: error.code || "EVENT_STATISTICS_FAILED",
  });
}

async function getOwnedEventStatistics(req, res) {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    if (!eventId) {
      throw new EventStatisticsError(
        "Event ID is required.",
        "EVENT_STATISTICS_EVENT_ID_REQUIRED",
        400,
      );
    }

    const { data: event, error } = await supabase
      .from("event")
      .select(EVENT_HIGHLIGHTS_SELECT)
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      throw new EventStatisticsError(
        "Event ownership could not be checked.",
        "EVENT_STATISTICS_EVENT_CHECK_FAILED",
        500,
      );
    }

    if (!event) {
      throw new EventStatisticsError(
        "Event not found or you do not have permission.",
        "EVENT_STATISTICS_EVENT_NOT_FOUND",
        404,
      );
    }

    const statistics = await loadEventStatisticsData(supabase, event);
    return res.status(200).json({ success: true, ...statistics });
  } catch (error) {
    return handleEventStatisticsError(res, error);
  }
}

async function getPublicEventHighlights(req, res) {
  try {
    const eventCode = String(req.params.eventCode || "")
      .trim()
      .toUpperCase();

    if (!eventCode) {
      throw new EventHighlightsError(
        "Event code is required.",
        "HIGHLIGHTS_EVENT_CODE_REQUIRED",
        400,
      );
    }

    const { data: event, error } = await supabase
      .from("event")
      .select(EVENT_HIGHLIGHTS_SELECT)
      .eq("event_code", eventCode)
      .maybeSingle();

    if (error) {
      throw new EventHighlightsError(
        "Event could not be loaded.",
        "HIGHLIGHTS_EVENT_QUERY_FAILED",
        500,
      );
    }

    if (!event) {
      throw new EventHighlightsError(
        "Event not found.",
        "HIGHLIGHTS_EVENT_NOT_FOUND",
        404,
      );
    }

    const sharingStatus = await getHighlightsSharingStatus(event);
    if (sharingStatus) {
      const messages = {
        EVENT_ADMIN_SUSPENDED: "This event is temporarily unavailable.",
        HIGHLIGHTS_NOT_PUBLIC: "Event Highlights becomes shareable after the event is ended.",
        HIGHLIGHTS_GALLERY_DISABLED: "Gallery access is disabled by the event admin.",
      };
      throw new EventHighlightsError(messages[sharingStatus], sharingStatus, 403);
    }

    const payload = await buildEventHighlightsResponse(event, sharingStatus);
    return res.status(200).json({ success: true, ...payload });
  } catch (error) {
    return handleEventHighlightsError(res, error);
  }
}

async function getPublicEventGallery(req, res) {
  try {
    const eventCode = req.params.eventCode?.trim().toUpperCase();
    const likeKey = req.query.like_key ? String(req.query.like_key).trim() : "";

    if (!eventCode) {
      return res.status(400).json({
        success: false,
        message: "Event code is required.",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        `
        event_id,
        event_name,
        event_slug,
        event_location,
        event_address,
        event_latitude,
        event_longitude,
        event_date,
        event_start_time,
        event_finish_time,
        event_code,
        description,
        event_cover_url,
        event_cover_storage_provider,
        event_cover_r2_display_key,
        is_event_active
      `,
      )
      .eq("event_code", eventCode)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event could not be loaded.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found.",
      });
    }

    if (event.is_event_active === false) {
      return res.status(403).json({
        success: false,
        message: "This event is not active.",
      });
    }

    const { data: settings, error: settingsError } = await supabase
      .from("event_settings")
      .select("allow_gallery_view, allow_likes")
      .eq("event_id", event.event_id)
      .maybeSingle();

    if (settingsError) {
      return res.status(500).json({
        success: false,
        message: "Gallery settings could not be loaded.",
        error: settingsError.message,
      });
    }

    if (settings?.allow_gallery_view === false) {
      return res.status(403).json({
        success: false,
        message: "Gallery access is disabled by the event admin.",
      });
    }

    const { data: guests, error: guestsError } = await supabase
      .from("event_guests")
      .select("guest_id, guest_name")
      .eq("event_id", event.event_id)
      .order("guest_name", { ascending: true });

    if (guestsError) {
      return res.status(500).json({
        success: false,
        message: "Guests could not be loaded.",
        error: guestsError.message,
      });
    }

    let media;

    try {
      media = await loadEventMediaForUi(event.event_id, { approvedOnly: true });
    } catch (mediaError) {
      return res.status(500).json({
        success: false,
        message: "Approved gallery could not be loaded.",
        error: mediaError.message,
      });
    }

    const galleryItems = (media || []).filter((item) =>
      ["image", "video", "message"].includes(item.media_type),
    );
    const mediaList = galleryItems.filter(
      (item) =>
        ["image", "video"].includes(item.media_type) && Boolean(item.media_url),
    );
    const messageList = galleryItems.filter(
      (item) =>
        item.media_type === "message" &&
        typeof item.message === "string" &&
        item.message.trim() !== "",
    );
    const mediaIds = mediaList.map((item) => item.media_id);

    let likes = [];

    if (mediaIds.length > 0) {
      const { data: likesData, error: likesError } = await supabase
        .from("media_likes")
        .select("media_id, like_key")
        .in("media_id", mediaIds);

      if (likesError) {
        return res.status(500).json({
          success: false,
          message: "Like counts could not be loaded.",
          error: likesError.message,
        });
      }

      likes = likesData || [];
    }

    const likesCountByMediaId = new Map();
    const likedByCurrentVisitor = new Set();

    likes.forEach((like) => {
      likesCountByMediaId.set(
        like.media_id,
        (likesCountByMediaId.get(like.media_id) || 0) + 1,
      );

      if (likeKey && like.like_key === likeKey) {
        likedByCurrentVisitor.add(like.media_id);
      }
    });

    const mediaWithLikes = mediaList.map((item) => ({
      ...item,
      likes_count: likesCountByMediaId.get(item.media_id) || 0,
      user_liked: likedByCurrentVisitor.has(item.media_id),
    }));

    return res.status(200).json({
      success: true,
      event,
      settings: {
        allow_likes: settings?.allow_likes !== false,
      },
      guests: guests || [],
      media: mediaWithLikes,
      messages: messageList,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Public gallery loading failed.",
      error: error.message,
    });
  }
}

async function getApprovedEventImages(eventId) {
  try {
    // Read from the base media table through the archive loader so R2 fields
    // such as storage_provider and r2_display_key are available to the PDF
    // generator. The legacy events_media view predates those columns.
    const mediaItems = await getApprovedArchiveMedia(eventId);

    return {
      data: mediaItems.filter(
        (item) =>
          item &&
          item.media_type === "image" &&
          item.media_status === "approved" &&
          (item.media_url || item.r2_display_key),
      ),
      error: null,
    };
  } catch (error) {
    return {
      data: null,
      error,
    };
  }
}

async function getApprovedArchiveMedia(eventId) {
  const pageSize = 500;
  const mediaItems = [];

  const [{ data: mediaTypes, error: typeError }, { data: guests, error: guestError }] =
    await Promise.all([
      supabase.from("media_type").select("media_type_id, media_type"),
      supabase
        .from("event_guests")
        .select("guest_id, guest_name")
        .eq("event_id", eventId),
    ]);

  if (typeError || guestError) {
    throw new EventArchiveError(
      "Approved event content metadata could not be loaded.",
      "ARCHIVE_MEDIA_METADATA_FAILED",
      500,
    );
  }

  const typeById = new Map(
    (mediaTypes || []).map((item) => [
      String(item.media_type_id),
      item.media_type,
    ]),
  );
  const guestById = new Map(
    (guests || []).map((item) => [
      String(item.guest_id),
      item.guest_name,
    ]),
  );

  for (let from = 0; ; from += pageSize) {
    const { data, error } = await supabase
      .from("media")
      .select(
        `
        media_id,
        guest_id,
        media_type_id,
        media_url,
        message,
        media_status,
        media_created_at,
        storage_provider,
        r2_original_key,
        r2_display_key,
        original_mime_type
      `,
      )
      .eq("event_id", eventId)
      .eq("media_status", "approved")
      .order("media_created_at", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) {
      throw new EventArchiveError(
        "Approved event content could not be loaded.",
        "ARCHIVE_MEDIA_QUERY_FAILED",
        500,
      );
    }

    mediaItems.push(
      ...(data || []).map((item) => ({
        ...item,
        media_type: typeById.get(String(item.media_type_id)) || null,
        guest_name: guestById.get(String(item.guest_id)) || null,
      })),
    );

    if (!data || data.length < pageSize) {
      break;
    }
  }

  return mediaItems;
}

function handleEventArchiveError(res, error) {
  console.error("Event archive error:", {
    code: error.code,
    message: error.message,
  });

  if (res.headersSent) {
    if (!res.destroyed) res.destroy(error);
    return;
  }

  const statusCode =
    error instanceof EventArchiveError ? error.statusCode : 500;

  return res.status(statusCode).json({
    success: false,
    message:
      statusCode < 500
        ? error.message
        : "The event archive could not be prepared.",
    code: error.code || "EVENT_ARCHIVE_FAILED",
  });
}

async function createEventArchiveTicket(req, res) {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;
    const options = normalizeArchiveOptions(req.body || {});
    const { data: event, error } = await supabase
      .from("event")
      .select("event_id, user_id")
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      throw new EventArchiveError(
        "Event ownership could not be checked.",
        "ARCHIVE_EVENT_CHECK_FAILED",
        500,
      );
    }

    if (!event) {
      throw new EventArchiveError(
        "Event not found or you do not have permission.",
        "ARCHIVE_EVENT_NOT_FOUND",
        404,
      );
    }

    const ticket = createArchiveTicket({
      userId,
      eventId: event.event_id,
      options,
    });

    return res.status(201).json({
      success: true,
      ticket,
      expires_in: 300,
    });
  } catch (error) {
    return handleEventArchiveError(res, error);
  }
}

async function downloadEventArchive(req, res) {
  try {
    const { eventId } = req.params;
    const ticket = verifyArchiveTicket(req.query.ticket, eventId);
    const { data: event, error } = await supabase
      .from("event")
      .select(
        `
        event_id,
        event_name,
        event_slug,
        event_location,
        event_address,
        event_date,
        event_start_time,
        event_finish_time,
        event_code,
        description,
        is_event_active,
        is_event_private,
        user_id
      `,
      )
      .eq("event_id", eventId)
      .eq("user_id", ticket.userId)
      .maybeSingle();

    if (error) {
      throw new EventArchiveError(
        "Event could not be checked.",
        "ARCHIVE_EVENT_CHECK_FAILED",
        500,
      );
    }

    if (!event) {
      throw new EventArchiveError(
        "Event not found or you do not have permission.",
        "ARCHIVE_EVENT_NOT_FOUND",
        404,
      );
    }

    const mediaItems = await getApprovedArchiveMedia(eventId);

    return await streamEventArchive({
      req,
      res,
      event,
      mediaItems,
      options: ticket.options,
      async resolveMediaUrl(media, mediaKind, quality) {
        if (
          quality === "original" &&
          media.storage_provider === "r2" &&
          media.r2_original_key
        ) {
          const buffer = await getOriginalObjectBuffer(
            media.r2_original_key,
            {
              maxBytes: 50 * 1024 * 1024,
            },
          );

          return {
            buffer,
            key: media.r2_original_key,
            contentType: media.original_mime_type || null,
            contentLength: buffer.length,
          };
        }

        if (quality === "original") {
          return signedDeliveryUrl(media.media_url);
        }

        return mediaKind === "video"
          ? videoDeliveryUrl(media.media_url, "archive")
          : imageDeliveryUrl(media.media_url, "archive");
      },
      logger: console,
    });
  } catch (error) {
    return handleEventArchiveError(res, error);
  }
}

function getValidApprovedImages(media) {
  return (media || []).filter(
    (item) =>
      item &&
      item.media_url &&
      item.media_status === "approved" &&
      item.media_type === "image",
  ).map((item) => ({
    ...item,
    media_url: imageDeliveryUrl(item.media_url, "pdf"),
  }));
}

function encodeDownloadFileName(fileName) {
  return encodeURIComponent(fileName);
}

async function buildAndSendMemoryBook(res, event, media) {
  const validImages = getValidApprovedImages(media);

  if (validImages.length === 0) {
    return res.status(404).json({
      success: false,
      message: "No approved photos are available for the Memory Book.",
    });
  }

  const { buffer, includedCount, skippedCount } =
    await buildEventMemoryBookPdf({
      event: {
        ...event,
        event_cover_url: event.event_cover_url
          ? imageDeliveryUrl(event.event_cover_url, "pdf")
          : null,
      },
      media: validImages,
      logger: console,
    });

  const fileName = createMemoryBookFileName(event);
  const encodedFileName = encodeDownloadFileName(fileName);

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${fileName}"; filename*=UTF-8''${encodedFileName}`,
  );
  res.setHeader("Content-Length", String(buffer.length));
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("X-SnapUp-PDF-Engine", "memory-book-v3");
  res.setHeader("X-SnapUp-PDF-Design", "editorial-album-v3");
  res.setHeader("X-Memory-Book-Photos", String(includedCount));
  res.setHeader("X-Memory-Book-Skipped", String(skippedCount));

  return res.status(200).send(buffer);
}

function handleMemoryBookError(res, error) {
  console.error("Memory Book PDF error:", error);

  if (error instanceof MemoryBookPdfError) {
    const statusCode = error.code === "NO_RENDERABLE_IMAGES" ? 422 : 500;

    return res.status(statusCode).json({
      success: false,
      message:
        error.code === "NO_RENDERABLE_IMAGES"
          ? "Approved photos exist, but none could be prepared for the PDF."
          : "Memory Book resources are incomplete.",
      error: error.message,
    });
  }

  return res.status(500).json({
    success: false,
    message: "The Memory Book PDF could not be generated.",
    error: error.message,
  });
}

async function downloadEventMemoryBookV3(req, res) {
  try {
    const userId = req.user.user_id;
    const { eventId } = req.params;

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        `
        event_id,
        event_name,
        event_slug,
        event_location,
        event_address,
        event_latitude,
        event_longitude,
        event_date,
        event_start_time,
        event_finish_time,
        event_code,
        description,
        event_cover_url,
        event_cover_storage_provider,
        event_cover_r2_display_key,
        user_id
      `,
      )
      .eq("event_id", eventId)
      .eq("user_id", userId)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event could not be checked.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found or you do not have permission.",
      });
    }

    const { data: media, error: mediaError } =
      await getApprovedEventImages(eventId);

    if (mediaError) {
      return res.status(500).json({
        success: false,
        message: "Approved photos could not be loaded.",
        error: mediaError.message,
      });
    }

    return await buildAndSendMemoryBook(res, event, media);
  } catch (error) {
    return handleMemoryBookError(res, error);
  }
}

async function downloadPublicMemoryBook(req, res) {
  try {
    const eventCode = req.params.eventCode?.trim().toUpperCase();

    if (!eventCode) {
      return res.status(400).json({
        success: false,
        message: "Event code is required.",
      });
    }

    const { data: event, error: eventError } = await supabase
      .from("event")
      .select(
        `
        event_id,
        event_name,
        event_slug,
        event_location,
        event_address,
        event_latitude,
        event_longitude,
        event_date,
        event_start_time,
        event_finish_time,
        event_code,
        description,
        event_cover_url,
        is_event_active
      `,
      )
      .eq("event_code", eventCode)
      .maybeSingle();

    if (eventError) {
      return res.status(500).json({
        success: false,
        message: "Event could not be loaded.",
        error: eventError.message,
      });
    }

    if (!event) {
      return res.status(404).json({
        success: false,
        message: "Event not found.",
      });
    }

    if (event.is_event_active === false) {
      return res.status(403).json({
        success: false,
        message: "This event is not active.",
      });
    }

    const { data: settings, error: settingsError } = await supabase
      .from("event_settings")
      .select("allow_gallery_view")
      .eq("event_id", event.event_id)
      .maybeSingle();

    if (settingsError) {
      return res.status(500).json({
        success: false,
        message: "Gallery settings could not be loaded.",
        error: settingsError.message,
      });
    }

    if (settings?.allow_gallery_view === false) {
      return res.status(403).json({
        success: false,
        message: "Gallery access is disabled by the event admin.",
      });
    }

    const { data: media, error: mediaError } =
      await getApprovedEventImages(event.event_id);

    if (mediaError) {
      return res.status(500).json({
        success: false,
        message: "Approved photos could not be loaded.",
        error: mediaError.message,
      });
    }

    return await buildAndSendMemoryBook(res, event, media);
  } catch (error) {
    return handleMemoryBookError(res, error);
  }
}

async function getPublicEventGalleryBySlug(req, res) {
  try {
    const eventSlug = String(req.params.eventSlug || "")
      .trim()
      .toLowerCase();

    if (!eventSlug || eventSlug.length > 120) {
      return res.status(400).json({
        success: false,
        message: "Event address is invalid.",
      });
    }

    const { data: event, error } = await supabase
      .from("event")
      .select("event_code")
      .eq("event_slug", eventSlug)
      .maybeSingle();

    if (error) {
      return res.status(500).json({
        success: false,
        message: "Event could not be loaded.",
        error: error.message,
      });
    }

    if (!event?.event_code) {
      return res.status(404).json({
        success: false,
        message: "Event not found.",
      });
    }

    req.params.eventCode = event.event_code;
    return getPublicEventGallery(req, res);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Server error.",
      error: error.message,
    });
  }
}

module.exports = {
  createEvent,
  getEventByCode,
  getEventDetail,
  updateEventCover,
  removeEventCover,
  updateEventBasicInfo,
  updateEventLocation,
  updateEventSettings,
  deleteEvent,
  getEventGuests,
  getOwnedEventStatistics,
  getOwnedEventHighlights,
  getPublicEventHighlights,
  getPublicEventGallery,
  getPublicEventGalleryBySlug,
  createEventArchiveTicket,
  downloadEventArchive,
  downloadEventMemoryBookV3,
  downloadPublicMemoryBook,
};
