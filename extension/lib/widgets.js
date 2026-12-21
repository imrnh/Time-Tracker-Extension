import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import St from 'gi://St';

export function hbox(styleClass = '', children = [], params = {}) {
    const box = new St.BoxLayout({
        orientation: Clutter.Orientation.HORIZONTAL,
        style_class: styleClass,
        ...params,
    });
    for (const child of children) {
        if (child)
            box.add_child(child);
    }
    return box;
}

export function vbox(styleClass = '', children = [], params = {}) {
    const box = new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: styleClass,
        ...params,
    });
    for (const child of children) {
        if (child)
            box.add_child(child);
    }
    return box;
}

export function spacer(xExpand = true, yExpand = false) {
    return new St.Widget({x_expand: xExpand, y_expand: yExpand});
}

export function label(text = '', styleClass = '', params = {}) {
    return new St.Label({
        text,
        style_class: styleClass,
        y_align: Clutter.ActorAlign.CENTER,
        ...params,
    });
}

export function wrapLabel(text = '', styleClass = '', width = 0) {
    const params = {
        text,
        style_class: styleClass,
        x_expand: width > 0 ? false : true,
    };
    if (width > 0)
        params.width = width;

    const lbl = new St.Label(params);
    lbl.clutter_text.line_wrap = true;
    lbl.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    lbl.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
    return lbl;
}

export function ellipsize(lbl) {
    if (lbl?.clutter_text)
        lbl.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return lbl;
}

export function divider(styleClass = 'tt-divider') {
    return new St.Widget({
        style_class: styleClass,
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export function icon(iconName, {size = 16, styleClass = 'tt-icon', yAlign = Clutter.ActorAlign.CENTER} = {}) {
    return new St.Icon({
        icon_name: iconName,
        icon_size: size,
        style_class: styleClass,
        y_align: yAlign,
    });
}

export function entryField({
    hint = '',
    text = '',
    styleClass = '',
    width = 0,
    xExpand = true,
    onChanged = null,
    onActivate = null,
    accessibleName = '',
} = {}) {
    const classes = ['tt-field', styleClass].filter(Boolean).join(' ');
    const params = {
        style_class: classes,
        hint_text: hint,
        text,
        can_focus: true,
        x_expand: xExpand,
        y_align: Clutter.ActorAlign.CENTER,
    };
    if (width > 0)
        params.width = width;
    if (accessibleName || hint)
        params.accessible_name = accessibleName || hint;

    const entry = new St.Entry(params);
    if (onChanged)
        entry.connect('notify::text', () => onChanged(entry.text));
    if (onActivate) {
        const textActor = entry.clutter_text;
        if (textActor)
            textActor.connect('activate', () => onActivate(entry));
    }
    return entry;
}

export function button(content, {
    styleClass = 'tt-btn',
    onClicked = null,
    accessibleName = '',
    xExpand = false,
    xAlign = Clutter.ActorAlign.START,
} = {}) {
    let child = content;
    let textLabel = null;
    if (typeof content === 'string') {
        textLabel = new St.Label({
            text: content,
            y_align: Clutter.ActorAlign.CENTER,
        });
        child = textLabel;
    }

    const btn = new St.Button({
        style_class: styleClass,
        can_focus: true,
        reactive: true,
        x_expand: xExpand,
        x_align: xAlign,
        y_align: Clutter.ActorAlign.CENTER,
        child,
        accessible_name: accessibleName || (typeof content === 'string' ? content : ''),
    });
    if (textLabel)
        btn.textLabel = textLabel;
    if (onClicked)
        btn.connect('clicked', () => onClicked(btn));
    return btn;
}

export function iconButton(iconName, {
    styleClass = 'tt-btn tt-icon-btn',
    onClicked = null,
    accessibleName = '',
    iconSize = 16,
    iconClass = 'tt-icon',
} = {}) {
    const ico = icon(iconName, {
        size: iconSize,
        styleClass: iconClass,
        yAlign: Clutter.ActorAlign.CENTER,
    });
    ico.x_align = Clutter.ActorAlign.CENTER;
    const btn = new St.Button({
        style_class: styleClass,
        can_focus: true,
        reactive: true,
        x_align: Clutter.ActorAlign.CENTER,
        y_align: Clutter.ActorAlign.CENTER,
        child: ico,
        accessible_name: accessibleName,
    });
    btn.iconActor = ico;
    if (onClicked)
        btn.connect('clicked', () => onClicked(btn));
    return btn;
}

export function setEnabled(btn, enabled) {
    if (!btn)
        return;
    const on = !!enabled;
    btn.reactive = on;
    btn.can_focus = on;
    if (on) {
        btn.remove_style_class_name('tt-disabled');
        btn.opacity = 255;
    } else {
        btn.add_style_class_name('tt-disabled');
        btn.opacity = 120;
    }
}

export function clearChildren(actor) {
    if (!actor)
        return;
    let child = actor.get_first_child();
    while (child) {
        const next = child.get_next_sibling();
        child.destroy();
        child = next;
    }
}

export function makeScroll(content, {
    styleClass = '',
    xExpand = true,
    yExpand = true,
    height = 0,
    width = 0,
    hPolicy = St.PolicyType.NEVER,
    vPolicy = St.PolicyType.AUTOMATIC,
    overlay = true,
} = {}) {
    const params = {
        style_class: styleClass,
        hscrollbar_policy: hPolicy,
        vscrollbar_policy: vPolicy,
        overlay_scrollbars: overlay,
        enable_mouse_scrolling: true,
        x_expand: xExpand,
        y_expand: yExpand,
        child: content,
    };
    if (height > 0)
        params.height = height;
    if (width > 0)
        params.width = width;
    return new St.ScrollView(params);
}

export function createDropdownButton({onClick, accessibleName = 'Choose an option'}) {
    const text = new St.Label({
        text: 'Select…',
        style_class: 'tt-dropdown-label tt-placeholder',
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
    ellipsize(text);

    const chevron = icon('pan-down-symbolic', {
        size: 14,
        styleClass: 'tt-icon tt-dropdown-chevron',
    });

    const box = hbox('tt-row-tight', [text, chevron], {
        x_expand: true,
        y_align: Clutter.ActorAlign.CENTER,
    });

    const btn = new St.Button({
        style_class: 'tt-field tt-dropdown',
        can_focus: true,
        reactive: true,
        x_expand: true,
        child: box,
        accessible_name: accessibleName,
    });
    btn.connect('clicked', () => {
        if (btn.reactive)
            onClick(btn);
    });

    return {
        button: btn,
        label: text,
        chevron,
        setText(value, placeholder = false) {
            text.text = value;
            if (placeholder)
                text.add_style_class_name('tt-placeholder');
            else
                text.remove_style_class_name('tt-placeholder');
            btn.accessible_name = placeholder ? accessibleName : `${accessibleName}: ${value}`;
        },
        setEnabled(enabled) {
            setEnabled(btn, enabled);
        },
        destroy() {
            btn.destroy();
        },
    };
}

export function showMessage(lbl, message) {
    if (!lbl)
        return;
    lbl.text = message || '';
    lbl.visible = !!message;
}

export function setFieldInvalid(entry, invalid) {
    if (!entry)
        return;
    if (invalid)
        entry.add_style_class_name('tt-invalid');
    else
        entry.remove_style_class_name('tt-invalid');
}

export function wrapWithPadding(child, styleClass) {
    return new St.Bin({
        style_class: styleClass,
        x_expand: true,
        child,
    });
}
