use std::path::PathBuf;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
fn pick_backup_json(app: tauri::AppHandle) -> Result<Option<String>, String> {
    let selected = app
        .dialog()
        .file()
        .add_filter("Резервная копия JSON", &["json"])
        .blocking_pick_file();

    let Some(file_path) = selected else {
        return Ok(None);
    };

    let path = file_path
        .into_path()
        .map_err(|_| "Не удалось определить путь к выбранному файлу".to_string())?;

    std::fs::read_to_string(&path)
        .map(Some)
        .map_err(|error| format!("Не удалось прочитать файл {}: {}", path.display(), error))
}

fn template_bytes(name: &str) -> Option<&'static [u8]> {
    match name {
        "edinyi_shablon_massovoi_zagruzki.xlsx" => {
            Some(include_bytes!("../../web/edinyi_shablon_massovoi_zagruzki.xlsx"))
        }
        "obrazec_kartochek_obedinennyi.xlsx" => {
            Some(include_bytes!("../../web/obrazec_kartochek_obedinennyi.xlsx"))
        }
        "obrazec_bazy_voennosluzhashchih.xlsx" => {
            Some(include_bytes!("../../web/obrazec_bazy_voennosluzhashchih.xlsx"))
        }
        "obrazec_bystroi_zalivki_osnovanii.xlsx" => {
            Some(include_bytes!("../../web/obrazec_bystroi_zalivki_osnovanii.xlsx"))
        }
        "obrazec_zalivki_dat_smerti.xlsx" => {
            Some(include_bytes!("../../web/obrazec_zalivki_dat_smerti.xlsx"))
        }
        "obrazec_poluchateley_vyplat.xlsx" => {
            Some(include_bytes!("../../web/obrazec_poluchateley_vyplat.xlsx"))
        }
        "obrazec_vyplat_i_statusov.xlsx" => {
            Some(include_bytes!("../../web/obrazec_vyplat_i_statusov.xlsx"))
        }
        "obrazec_rodstvennikov.xlsx" => {
            Some(include_bytes!("../../web/obrazec_rodstvennikov.xlsx"))
        }
        _ => None,
    }
}

#[tauri::command]
fn save_bundled_template(
    app: tauri::AppHandle,
    template_name: String,
    suggested_name: String,
) -> Result<Option<String>, String> {
    let bytes = template_bytes(&template_name)
        .ok_or_else(|| format!("Неизвестный шаблон: {}", template_name))?;

    let selected = app
        .dialog()
        .file()
        .add_filter("Excel", &["xlsx"])
        .set_file_name(&suggested_name)
        .blocking_save_file();

    let Some(file_path) = selected else {
        return Ok(None);
    };

    let mut path: PathBuf = file_path
        .into_path()
        .map_err(|_| "Не удалось определить путь сохранения".to_string())?;

    if path.extension().is_none() {
        path.set_extension("xlsx");
    }

    std::fs::write(&path, bytes)
        .map_err(|error| format!("Не удалось сохранить {}: {}", path.display(), error))?;

    Ok(Some(path.display().to_string()))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            pick_backup_json,
            save_bundled_template
        ])
        .run(tauri::generate_context!())
        .expect("error while running the document registry application");
}
